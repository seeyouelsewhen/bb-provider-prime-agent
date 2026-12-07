"""bb host tools for the bb thread this session runs in."""

import asyncio
import contextvars
import functools
import importlib
import inspect
import itertools
import json
import os
import queue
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


def _endpoint(target: dict):
    endpoint = target["socket"]
    if endpoint.startswith("tcp:"):
        _, host, port, token = endpoint.split(":", 3)
        if host != "127.0.0.1":
            raise ValueError("bb bridge must be on loopback")
        return (host, int(port)), token
    return endpoint, None


def _message(target: dict, method: str, params: dict) -> bytes:
    _, token = _endpoint(target)
    request = {"method": method, "params": params}
    prefix = (token + "\n").encode() if token is not None else b""
    return prefix + json.dumps(request).encode() + b"\n"


def _connect(target: dict):
    address, token = _endpoint(target)
    sock = socket.socket(socket.AF_INET if token is not None else socket.AF_UNIX)
    sock.settimeout(5)
    try:
        sock.connect(address)
    except BaseException:
        sock.close()
        raise
    return sock


async def _request(method: str, **params):
    target = _target()
    address, token = _endpoint(target)
    if token is not None:
        reader, writer = await asyncio.open_connection(*address)
    else:
        reader, writer = await asyncio.open_unix_connection(address)
    try:
        writer.write(_message(target, method, params))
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

    options: [str | {"label": str, "description": str}]. Keep labels short (1-4 words): the label is the value
    the user (or `bb thread interactions answer --choice`) gives; put details in the description.

    When the user takes longer than the cell timeout the cell is backgrounded and its
    [cell-done] notice brings the answer."""
    return await _request("ask_user", question=question, options=options, allow_free_text=allow_free_text)


async def ask_form(questions: list[dict]) -> dict:
    """Ask several related questions in one bb card and block until they are answered.

    Each question: {"id": str, "prompt": str, "header": str (short label, optional),
    "options": [str | {"label": str, "description": str}] (optional; short labels, 1-4 words, details in description),
    "multi": bool (several options may be chosen),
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
            target = {"socket": self._socket_path}
            with _connect(target) as sock:
                sock.sendall(_message(target, request["method"], request["params"]))
                sock.recv(65536)
        except Exception:
            pass


_SUMMARY_TEXT = 300
_RESULT_TEXT = 4000
_IN_SKILL: contextvars.ContextVar[bool] = contextvars.ContextVar("bb_in_skill", default=False)
_CALL_IDS = itertools.count(1)
_QUEUE_MAX = 2000
_EVENTS: "queue.Queue[dict]" = queue.Queue()
_logged: set[str] = set()
_INSTRUMENTED = "__bb_instrumented__"
_instrumented_modules: set[str] = set()
_skills_named = False
_sender: threading.Thread | None = None


def _log_once(what: str, error: BaseException) -> None:
    """Skill rows are a convenience: whatever goes wrong here costs rows, never a cell. Said once per cause."""
    if what in _logged:
        return
    _logged.add(what)
    try:
        print(f"bb: no skill rows for {what}: {type(error).__name__}: {error}", file=sys.__stderr__)
    except Exception:
        pass


def _short(value) -> str:
    """One argument for the row: text as is (cut), numbers and flags by repr, containers by size, else the type."""
    if isinstance(value, str):
        return value[:_SUMMARY_TEXT]
    if value is None or isinstance(value, (bool, int, float)):
        return repr(value)
    if isinstance(value, (list, tuple, set, frozenset, dict)):
        return f"{type(value).__name__}({len(value)})"
    return f"<{type(value).__name__}>"


def _result_text(value) -> str:
    """The result for the transcript row: its `text` when it has one, else the text itself or its repr, cut."""
    text = getattr(value, "text", None)
    if not isinstance(text, str):
        text = value if isinstance(value, str) else repr(value)
    return text[:_RESULT_TEXT]


def _send_events() -> None:
    while True:
        event = _EVENTS.get()
        try:
            target = _target()
            with _connect(target) as sock:
                sock.sendall(_message(target, "skill_call", event))
                sock.recv(65536)
        except Exception:
            pass


def _report(event: dict) -> None:
    """Queued for the sender thread, which the call never waits for."""
    global _sender
    if _sender is None:
        _sender = threading.Thread(target=_send_events, daemon=True)
        _sender.start()
    _EVENTS.put(event)


def _summarize_args(signature, args, kwargs) -> dict:
    try:
        bound = signature.bind_partial(*args, **kwargs) if signature else None
        items = bound.arguments.items() if bound else []
        return {name: _short(value) for name, value in items if not name.startswith("_")}
    except Exception:
        return {f"arg{i}": _short(value) for i, value in enumerate(args)} | {k: _short(v) for k, v in kwargs.items()}


def _no_end(result=None, error: BaseException | None = None) -> None:
    return None


def _call_events(skill: str, name: str, signature, args, kwargs):
    """Reports the start of a call and returns what reports its end. Neither can raise: a call that worked stays one.

    The end of a reported call is always queued, so a row is never left open."""
    try:
        if _EVENTS.qsize() >= _QUEUE_MAX:
            # the bridge does not keep up (or is gone): this call is not reported at all, never half of it
            return _no_end
        call = f"{os.getpid()}:{next(_CALL_IDS)}"
        started = time.monotonic()
        arguments = _summarize_args(signature, args, kwargs)
        _report({"id": call, "phase": "start", "skill": skill, "fn": name, "args": arguments})
    except Exception as error:
        _log_once("a call", error)
        return _no_end

    def end(result=None, error: BaseException | None = None) -> None:
        try:
            elapsed = round((time.monotonic() - started) * 1000)
            event = {"id": call, "phase": "end", "skill": skill, "fn": name, "ms": elapsed}
            if error is not None:
                event["error"] = f"{type(error).__name__}: {error}"[:_RESULT_TEXT]
            else:
                event["result"] = _result_text(result)
            _report(event)
        except Exception as problem:
            _log_once("a result", problem)
            try:
                _report({"id": call, "phase": "end", "skill": skill, "fn": name, "error": "result not shown"})
            except Exception:
                pass

    return end


def _instrument_function(skill: str, name: str, fn):
    """The same function; each outermost call is reported to the bridge. Signature, result and errors are kept."""
    try:
        signature = inspect.signature(fn)
    except (TypeError, ValueError):
        signature = None
    if inspect.iscoroutinefunction(fn):

        @functools.wraps(fn)
        async def wrapper(*args, **kwargs):
            if _IN_SKILL.get():
                return await fn(*args, **kwargs)
            token = _IN_SKILL.set(True)
            end = _call_events(skill, name, signature, args, kwargs)
            try:
                result = await fn(*args, **kwargs)
            except BaseException as error:
                end(error=error)
                raise
            finally:
                _IN_SKILL.reset(token)
            end(result)
            return result

    else:

        @functools.wraps(fn)
        def wrapper(*args, **kwargs):
            if _IN_SKILL.get():
                return fn(*args, **kwargs)
            token = _IN_SKILL.set(True)
            end = _call_events(skill, name, signature, args, kwargs)
            try:
                result = fn(*args, **kwargs)
            except BaseException as error:
                end(error=error)
                raise
            finally:
                _IN_SKILL.reset(token)
            end(result)
            return result

    setattr(wrapper, _INSTRUMENTED, True)
    return wrapper


def _instrument_module(skill: str, module) -> None:
    root = skill.split(".")[0]
    try:
        items = list(vars(module).items())
    except Exception as error:
        _log_once(skill, error)
        return
    for name, fn in items:
        try:
            if name.startswith("_") or not callable(fn) or inspect.isclass(fn) or getattr(fn, _INSTRUMENTED, False):
                continue
            if inspect.isgeneratorfunction(fn) or inspect.isasyncgenfunction(fn):
                continue
            if str(getattr(fn, "__module__", "")).split(".")[0] != root:
                continue
            setattr(module, name, _instrument_function(skill, name, fn))
        except Exception as error:
            _log_once(f"{skill}.{name}", error)


def _lives_under(module, root: str) -> bool:
    """The module's file is inside the skill's own directory: only then are its calls the skill's."""
    try:
        path = os.path.realpath(module.__file__)
        base = os.path.realpath(root)
        return path == base or path.startswith(base + os.sep)
    except Exception:
        return False


def _instrument_skills() -> None:
    """Wraps the public functions of the skill modules the bridge names (module -> the skill's directory), once each.

    The module object in `sys.modules` is the one the kernel namespace holds."""
    global _skills_named
    if _skills_named:
        return
    try:
        names = _call_sync("skills")
    except Exception:
        return
    _skills_named = bool(names)
    roots = names if isinstance(names, dict) else {}
    for skill, root in roots.items():
        module = sys.modules.get(skill)
        if skill == __name__.split(".")[0] or skill in _instrumented_modules or not isinstance(module, type(sys)):
            continue
        if not _lives_under(module, root):
            # a skill named like a stdlib or installed module (`secrets`, `json`): that module is not the skill's
            _instrumented_modules.add(skill)
            continue
        _instrument_module(skill, module)
        _instrumented_modules.add(skill)


def _call_sync(method: str, **params):
    target = _target()
    with _connect(target) as sock:
        sock.settimeout(2)
        sock.sendall(_message(target, method, params))
        data = b""
        while not data.endswith(b"\n"):
            chunk = sock.recv(65536)
            if not chunk:
                break
            data += chunk
    reply = json.loads(data)
    if "error" in reply:
        raise RuntimeError(reply["error"])
    return reply["result"]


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

    setattr(run, _INSTRUMENTED, True)  # reported as a diff above; not a skill call row
    module.run = run


_attached = False


def _attach_session() -> None:
    """Mirrors stdout/stderr and `edit()` to the bridge.

    The session may be registered after the kernel started: this is tried again at each cell."""
    global _attached
    if _attached:
        return
    try:
        target = _target()
        from rlm import repl

        tee = _StreamTee(target["socket"], repl.current_cell_id)
        tee.wrap(sys.stdout, "stdout")
        tee.wrap(sys.stderr, "stderr")
    except Exception:
        return
    _attached = True
    _wrap_edit()


def _attach() -> None:
    """The kernel's bootstrap imports the skills after this module and the bridge may register the session later:
    attach and wrap the skills once the bootstrap's cell has yielded, and again at each cell start until that worked.

    Nothing here may break the kernel or a cell. `rlm.repl._compile_cell` is private to the kernel runtime: if it is
    not there, the hook is skipped and the skills are wrapped once after the bootstrap, or not at all (no rows)."""

    def settle() -> None:
        try:
            _attach_session()
            _instrument_skills()
        except Exception as error:
            _log_once("attach", error)

    try:
        from rlm import repl

        compile_cell = repl._compile_cell

        @functools.wraps(compile_cell)
        def hooked(*args, **kwargs):
            settle()
            return compile_cell(*args, **kwargs)

        repl._compile_cell = hooked
    except ImportError:
        pass  # not a Prime kernel (no `rlm`): nothing to hook, not a problem
    except Exception as error:
        _log_once("hook", error)
    try:
        asyncio.get_running_loop().call_soon(settle)
    except RuntimeError:
        settle()
    except Exception as error:
        _log_once("start", error)


try:
    _attach()
except Exception as error:  # never fail the import of `bb`
    _log_once("import", error)
