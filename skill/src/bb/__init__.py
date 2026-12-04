"""bb host tools for the bb thread this session runs in."""

import asyncio
import functools
import importlib
import json
import os
import socket
import sys
import threading
import time
from pathlib import Path

_SESSIONS = Path(__file__).resolve().parents[2] / "sessions"
_STREAM_BATCH_SECONDS = 0.1
_STREAM_CELL_CAP = 64 * 1024


def _target() -> dict:
    entry = _SESSIONS / f"{os.environ.get('RLM_SESSION_ID', '')}.json"
    if not entry.is_file():
        raise RuntimeError("bb is unavailable: this session was not started from a bb thread")
    return json.loads(entry.read_text())


async def _request(method: str, **params):
    target = _target()
    reader, writer = await asyncio.open_unix_connection(target["socket"])
    try:
        writer.write(json.dumps({"method": method, "params": params}).encode() + b"\n")
        await writer.drain()
        line = await reader.readline()
    finally:
        writer.close()
    if not line:
        raise RuntimeError("bb bridge closed the connection")
    reply = json.loads(line)
    if "error" in reply:
        raise RuntimeError(reply["error"])
    return reply["result"]


async def tools() -> list[dict]:
    """The bb tools of this thread: [{"name", "description", "inputSchema"}]."""
    return await _request("tools")


async def call(name: str, args: dict | None = None) -> str:
    """Run the bb tool `name` with `args`; returns its text result."""
    return await _request("call", name=name, args=args or {})


async def ask_user(question: str, options: list | None = None, allow_free_text: bool = True) -> str:
    """Ask the user a question in bb and block until the answer: the chosen options joined with ", " or the free text.

    options: [str | {"label": str, "description": str}].

    When the user takes longer than the cell timeout the cell is backgrounded and its
    [cell-done] notice brings the answer."""
    return await _request("ask_user", question=question, options=options, allow_free_text=allow_free_text)


async def ask_form(questions: list[dict]) -> dict:
    """Ask several related questions in one bb card and block until they are answered.

    Each question: {"id": str, "prompt": str, "header": str (short label, optional),
    "options": [str | {"label": str, "description": str}] (optional), "multi": bool (several options may be chosen),
    "required": bool (default True), "free_text": bool (default True when there are no options)}.
    Returns {id: answer}: a string, or a list of strings for a multi-select question."""
    return await _request("ask_form", questions=questions)


async def plan(steps: list) -> None:
    """Show the plan of the current work in bb's todo panel. Call it again with the whole list whenever a step changes.

    steps: [str | {"step": str, "status": "pending" | "active" | "completed" | "failed"}].
    A plain string is a pending step."""
    await _request("plan", steps=steps)


async def notify(text: str) -> None:
    """Show a progress line on the running cell in the bb transcript."""
    await _request("notify", text=text)


class _StreamTee:
    """Mirrors a cell's stdout/stderr writes to the bridge in batches; the kernel's own capture is untouched."""

    def __init__(self, socket_path: str, current_cell) -> None:
        self._socket_path = socket_path
        self._current_cell = current_cell
        self._lock = threading.Lock()
        self._pending: list[tuple[str, str]] = []
        self._sent: dict[str, int] = {}
        self._wake = threading.Event()
        threading.Thread(target=self._run, daemon=True).start()

    def wrap(self, writer, stream: str) -> None:
        write = writer.write

        def tee(text: str) -> int:
            n = write(text)
            if text:
                self._add(stream, text)
            return n

        writer.write = tee

    def _add(self, stream: str, text: str) -> None:
        cell = self._current_cell()
        if cell is None:
            return
        with self._lock:
            sent = self._sent.get(cell, 0)
            if sent >= _STREAM_CELL_CAP:
                return
            if cell not in self._sent and len(self._sent) >= 8:
                del self._sent[next(iter(self._sent))]
            self._sent[cell] = sent + len(text)
            self._pending.append((stream, text[: _STREAM_CELL_CAP - sent]))
        self._wake.set()

    def _run(self) -> None:
        while True:
            self._wake.wait()
            time.sleep(_STREAM_BATCH_SECONDS)
            with self._lock:
                pending, self._pending = self._pending, []
                self._wake.clear()
            for stream in ("stdout", "stderr"):
                text = "".join(t for s, t in pending if s == stream)
                if text:
                    self._send({"method": "stream", "params": {"text": text, "stream": stream}})

    def _send(self, request: dict) -> None:
        try:
            with socket.socket(socket.AF_UNIX) as sock:
                sock.settimeout(5)
                sock.connect(self._socket_path)
                sock.sendall(json.dumps(request).encode() + b"\n")
                sock.recv(65536)
        except Exception:
            pass


def _wrap_edit() -> None:
    try:
        module = importlib.import_module("edit")
    except Exception:
        return
    original = module.run

    @functools.wraps(original)
    async def run(path: str, old_str: str, new_str: str) -> str:
        result = await original(path, old_str, new_str)
        try:
            await _request("diff", path=str(Path(path).expanduser().resolve()), old_str=old_str, new_str=new_str)
        except (OSError, RuntimeError):
            pass
        return result

    module.run = run


def _attach() -> None:
    try:
        target = _target()
        from rlm import repl

        tee = _StreamTee(target["socket"], repl.current_cell_id)
        tee.wrap(sys.stdout, "stdout")
        tee.wrap(sys.stderr, "stderr")
    except Exception:
        return
    _wrap_edit()


_attach()
