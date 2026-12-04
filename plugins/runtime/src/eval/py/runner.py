"""Standalone Python runner — subprocess wrapper used by omp-runtime.

NDJSON protocol over stdin/stdout. Host writes one JSON object per line;
wrapper writes typed frames back.
"""

from __future__ import annotations

import ast
import asyncio
import base64
import builtins
import codecs
import contextvars
import functools
import inspect
import io
import itertools
import json
import linecache
import locale
import math
import os
import re
import runpy
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
import tokenize
from pathlib import Path
from typing import Any, Callable

# ---------------------------------------------------------------------------
# Frame writer
# ---------------------------------------------------------------------------

_RAW_STDERR = sys.__stderr__
try:
    _FRAME_FD = os.dup(sys.__stdout__.fileno())
    _RAW_STDOUT = os.fdopen(_FRAME_FD, "w", encoding="utf-8", errors="backslashreplace")
    _CAPTURE_READ_FD, _capture_write_fd = os.pipe()
    os.dup2(_capture_write_fd, sys.__stdout__.fileno())
    os.close(_capture_write_fd)
except (AttributeError, OSError, ValueError, io.UnsupportedOperation):
    _RAW_STDOUT = sys.__stdout__
    _CAPTURE_READ_FD = None
_OUT_LOCK = threading.Lock()

try:
    _CONTROL_FD = os.dup(sys.__stdin__.fileno())
    _CONTROL_IN = os.fdopen(_CONTROL_FD, "r", encoding="utf-8")
    _devnull_fd = os.open(os.devnull, os.O_RDONLY)
    os.dup2(_devnull_fd, sys.__stdin__.fileno())
    os.close(_devnull_fd)
except (AttributeError, OSError, ValueError, io.UnsupportedOperation):
    _CONTROL_IN = sys.__stdin__


def _json_default(o: Any) -> Any:
    try:
        return repr(o)
    except Exception:
        return f"<unrepr {type(o).__name__}>"


def _emit(frame: dict) -> None:
    line = json.dumps(frame, ensure_ascii=False, default=_json_default)
    with _OUT_LOCK:
        _RAW_STDOUT.write(line)
        _RAW_STDOUT.write("\n")
        _RAW_STDOUT.flush()


# ---------------------------------------------------------------------------
# User stdout/stderr proxies
# ---------------------------------------------------------------------------


class _StreamProxy(io.TextIOBase):
    _MAX_BUFFER = 8192

    def __init__(self, kind: str) -> None:
        super().__init__()
        self._kind = kind
        self._lock = threading.Lock()
        self._buffers: dict[str, str] = {}

    def writable(self) -> bool:
        return True

    def isatty(self) -> bool:
        return False

    def write(self, data: Any) -> int:  # type: ignore[override]
        if not isinstance(data, str):
            data = str(data)
        if not data:
            return 0
        rid = _CURRENT_RID.get()
        if rid is None:
            _RAW_STDERR.write(data)
            _RAW_STDERR.flush()
            return len(data)
        emit_text = None
        with self._lock:
            buf = self._buffers.pop(rid, "") + data
            if len(buf) >= self._MAX_BUFFER:
                emit_text = buf
            else:
                nl = buf.rfind("\n")
                if nl >= 0:
                    emit_text = buf[: nl + 1]
                    rest = buf[nl + 1 :]
                    if rest:
                        self._buffers[rid] = rest
                else:
                    self._buffers[rid] = buf
        if emit_text:
            _emit({"type": self._kind, "id": rid, "data": emit_text})
        return len(data)

    def flush(self) -> None:
        rid = _CURRENT_RID.get()
        if rid is not None:
            self.flush_rid(rid)
        return None

    def flush_rid(self, rid: str) -> None:
        with self._lock:
            buf = self._buffers.pop(rid, None)
        if buf:
            _emit({"type": self._kind, "id": rid, "data": buf})


def _flush_stream_proxies(rid: str) -> None:
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, _StreamProxy):
            stream.flush_rid(rid)


# ---------------------------------------------------------------------------
# Runner state
# ---------------------------------------------------------------------------


class _RunnerState:
    def __init__(self) -> None:
        self.execution_count: int = 0
        self.user_ns: dict[str, Any] = {
            "__name__": "__main__",
            "__doc__": None,
            "__builtins__": builtins,
        }
        self.loop: asyncio.AbstractEventLoop | None = None
        self.active_executions: int = 0
        self.executing_tasks: dict[str, asyncio.Task | None] = {}
        self.interrupt_ids: set[str] = set()
        self.interrupted_tasks: set[asyncio.Task] = set()
        self.targeted_interrupts: bool = False
        self.capture_rid: str | None = None


_CURRENT_RID: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "omp_current_rid", default=None
)
_CURRENT_DISPLAYED_MATPLOTLIB_FIGURE_IDS: contextvars.ContextVar[set[int] | None] = (
    contextvars.ContextVar(
        "omp_displayed_matplotlib_figure_ids",
        default=None,
    )
)

_STATE = _RunnerState()


def _drain_captured_stdout() -> None:
    if _CAPTURE_READ_FD is None:
        return
    decoder = codecs.getincrementaldecoder("utf-8")("replace")
    while True:
        try:
            chunk = os.read(_CAPTURE_READ_FD, 65536)
        except OSError:
            return
        if not chunk:
            return
        text = decoder.decode(chunk)
        if not text:
            continue
        rid = _STATE.capture_rid
        if rid is None:
            _RAW_STDERR.write(text)
            _RAW_STDERR.flush()
        else:
            _emit({"type": "stdout", "id": rid, "data": text})


def _start_capture_drain() -> None:
    if _CAPTURE_READ_FD is None:
        return
    thread = threading.Thread(
        target=_drain_captured_stdout, name="omp-fd1-capture", daemon=True
    )
    thread.start()


# ---------------------------------------------------------------------------
# Magic source transformer
# ---------------------------------------------------------------------------

_ASSIGN_LINE_RE = re.compile(
    r"^(?P<indent>[ \t]*)(?P<lhs>[A-Za-z_][A-Za-z_0-9.\[\], ]*?)\s*=\s*(?P<rhs>.+)$"
)


def _fold_continuations(lines: list[str], start: int) -> tuple[str, int]:
    parts: list[str] = []
    i = start
    while i < len(lines):
        line = lines[i]
        if line.endswith("\\"):
            parts.append(line[:-1])
            i += 1
            continue
        parts.append(line)
        i += 1
        break
    return ("".join(parts), i - start)


def _quote_arg(text: str) -> str:
    return json.dumps(text, ensure_ascii=False)


_STRING_START_TOKENS = {
    getattr(tokenize, name, -1) for name in ("FSTRING_START", "TSTRING_START")
}
_STRING_END_TOKENS = {
    getattr(tokenize, name, -1) for name in ("FSTRING_END", "TSTRING_END")
}


def _magic_line_indices(lines: list[str]) -> set[int]:
    indices: set[int] = set()
    offset = 0
    while offset < len(lines):
        stream = itertools.chain(
            ("(\n",),
            (line + "\n" for line in itertools.islice(lines, offset, None)),
            (")\n",),
        )
        last_row = -1
        string_depth = 0
        try:
            for item in tokenize.generate_tokens(lambda: next(stream, "")):
                if item.type in _STRING_START_TOKENS:
                    string_depth += 1
                elif item.type in _STRING_END_TOKENS:
                    string_depth -= 1
                    continue
                if string_depth or item.type in (
                    tokenize.NL, tokenize.NEWLINE, tokenize.INDENT,
                    tokenize.DEDENT, tokenize.ENDMARKER, tokenize.COMMENT,
                ) or (item.type == tokenize.ERRORTOKEN and item.string.isspace()):
                    continue
                row = offset + item.start[0] - 2
                if row < offset or row >= len(lines) or row == last_row:
                    continue
                last_row = row
                stripped = lines[row].lstrip()
                if item.start[1] != len(lines[row]) - len(stripped):
                    continue
                assignment = _ASSIGN_LINE_RE.match(lines[row])
                rhs = assignment.group("rhs").strip() if assignment else ""
                if not stripped.startswith(("%", "!")) and not rhs.startswith(("%", "!")):
                    continue
                indices.add(row)
                if stripped.startswith("%%"):
                    return indices
                consumed = _fold_continuations(lines, row)[1] if stripped.startswith(("%", "!")) else 1
                offset = row + consumed
                break
            else:
                return indices
        except (tokenize.TokenError, IndentationError):
            return indices
    return indices


_COMMENT_PREAMBLE_RE = re.compile(r"(?:\s+|//[^\n]*|/\*.*?\*/|#[^\n]*)*", re.DOTALL)


def _strip_c_comment_preamble(source: str) -> str:
    end = _COMMENT_PREAMBLE_RE.match(source).end()
    line_start = source.rfind("\n", 0, end) + 1
    if not source[line_start:end].strip():
        end = line_start
    preamble = source[:end]
    if "//" not in preamble and "/*" not in preamble:
        return source
    return "\n" * preamble.count("\n") + source[end:]


def transform_cell(source: str) -> str:
    source = _strip_c_comment_preamble(source)
    if "%" not in source and "!" not in source:
        return source

    lines = source.splitlines()
    magic_lines = _magic_line_indices(lines)
    out: list[str] = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if i not in magic_lines:
            out.append(line)
            i += 1
            continue
        stripped = line.lstrip()
        indent = line[: len(line) - len(stripped)]

        if stripped.startswith("%%"):
            head, _ = _split_magic_head(stripped[2:])
            name, args = head
            body = "\n".join(lines[i + 1 :])
            out.append(
                f"{indent}__omp_magic_cell({_quote_arg(name)}, {_quote_arg(args)}, {_quote_arg(body)})"
            )
            return "\n".join(out)

        if stripped.startswith("%") and not stripped.startswith("%%"):
            folded, consumed = _fold_continuations(lines, i)
            stripped_folded = folded.lstrip()
            indent = folded[: len(folded) - len(stripped_folded)]
            head, _ = _split_magic_head(stripped_folded[1:])
            name, args = head
            call = "__omp_magic_async" if name == "load" else "__omp_magic"
            prefix = "await " if name == "load" else ""
            out.append(f"{indent}{prefix}{call}({_quote_arg(name)}, {_quote_arg(args)})")
            i += consumed
            continue

        if stripped.startswith("!"):
            folded, consumed = _fold_continuations(lines, i)
            stripped_folded = folded.lstrip()
            indent = folded[: len(folded) - len(stripped_folded)]
            cmd = stripped_folded[1:].strip()
            out.append(f"{indent}__omp_shell({_quote_arg(cmd)})")
            i += consumed
            continue

        m = _ASSIGN_LINE_RE.match(line)
        if m:
            rhs = m.group("rhs").strip()
            if rhs.startswith("!"):
                cmd = rhs[1:].strip()
                out.append(
                    f"{m.group('indent')}{m.group('lhs').rstrip()} = __omp_shell({_quote_arg(cmd)})"
                )
                i += 1
                continue
            if rhs.startswith("%") and not rhs.startswith("%%"):
                head, _ = _split_magic_head(rhs[1:])
                name, args = head
                call = "__omp_magic_async" if name == "load" else "__omp_magic"
                prefix = "await " if name == "load" else ""
                out.append(
                    f"{m.group('indent')}{m.group('lhs').rstrip()} = {prefix}{call}({_quote_arg(name)}, {_quote_arg(args)})"
                )
                i += 1
                continue

        out.append(line)
        i += 1

    return "\n".join(out)


def _split_magic_head(text: str) -> tuple[tuple[str, str], str]:
    text = text.lstrip()
    if not text:
        return ("", ""), ""
    m = re.match(r"([A-Za-z_][A-Za-z_0-9]*)(?:\s+(.*))?$", text)
    if not m:
        return ("", text), ""
    return (m.group(1), (m.group(2) or "").rstrip()), ""


# ---------------------------------------------------------------------------
# Magic registry
# ---------------------------------------------------------------------------

_LINE_MAGICS: dict[str, Callable[[str], Any]] = {}
_CELL_MAGICS: dict[str, Callable[[str, str], Any]] = {}


def line_magic(name: str) -> Callable[[Callable[[str], Any]], Callable[[str], Any]]:
    def decorator(fn: Callable[[str], Any]) -> Callable[[str], Any]:
        _LINE_MAGICS[name] = fn
        return fn

    return decorator


def cell_magic(
    name: str,
) -> Callable[[Callable[[str, str], Any]], Callable[[str, str], Any]]:
    def decorator(fn: Callable[[str, str], Any]) -> Callable[[str, str], Any]:
        _CELL_MAGICS[name] = fn
        return fn

    return decorator


def _emit_status(op: str, **data: Any) -> None:
    rid = _CURRENT_RID.get()
    if rid is None:
        return
    _emit({"type": "status", "id": rid, "event": {"op": op, **data}})


_SHELL_READ_CHUNK_BYTES = 8192
_SHELL_OUTPUT_MAX_BYTES = 1024 * 1024
_SHELL_OUTPUT_MAX_LINES = 3000
_SHELL_RESULT_CAPTURE_BYTES = _SHELL_OUTPUT_MAX_BYTES
_PIP_LINE_SCAN_CHARS = 64 * 1024
_SHELL_TRUNCATION_NOTICE = (
    f"[shell output truncated: over {_SHELL_OUTPUT_MAX_BYTES} bytes "
    f"or {_SHELL_OUTPUT_MAX_LINES} lines]\n"
)


def _process_output_encoding() -> str:
    return locale.getpreferredencoding(False) or "utf-8"


def _process_output_decoder(encoding: str) -> codecs.IncrementalDecoder:
    return codecs.getincrementaldecoder(encoding)(errors="replace")


def _take_prefix_by_lines(text: str, max_lines: int) -> str:
    if max_lines <= 0:
        return ""
    cursor = 0
    for _ in range(max_lines):
        newline = text.find("\n", cursor)
        if newline < 0:
            return text
        cursor = newline + 1
    return text[:cursor]


def _take_prefix_by_encoded_bytes(text: str, max_bytes: int, encoding: str) -> str:
    if max_bytes <= 0:
        return ""
    if len(text.encode(encoding, errors="replace")) <= max_bytes:
        return text
    lo = 0
    hi = len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if len(text[:mid].encode(encoding, errors="replace")) <= max_bytes:
            lo = mid
        else:
            hi = mid - 1
    return text[:lo]


class _ShellOutputLimiter:
    def __init__(self, *, max_bytes: int, max_lines: int, encoding: str) -> None:
        self._remaining_bytes = max_bytes
        self._remaining_lines = max_lines
        self._encoding = encoding
        self._truncated = False
        self._at_line_start = True

    def write(self, text: str) -> None:
        if not text or self._truncated:
            return
        limited = _take_prefix_by_lines(text, self._remaining_lines)
        truncated = limited != text
        byte_limited = _take_prefix_by_encoded_bytes(
            limited, self._remaining_bytes, self._encoding
        )
        truncated = truncated or byte_limited != limited
        if byte_limited:
            sys.stdout.write(byte_limited)
            sys.stdout.flush()
            self._remaining_bytes -= len(
                byte_limited.encode(self._encoding, errors="replace")
            )
            self._remaining_lines -= byte_limited.count("\n")
            self._at_line_start = byte_limited.endswith("\n")
        if truncated:
            self._emit_truncation_notice()

    def _emit_truncation_notice(self) -> None:
        if self._truncated:
            return
        prefix = "" if self._at_line_start else "\n"
        sys.stdout.write(prefix + _SHELL_TRUNCATION_NOTICE)
        sys.stdout.flush()
        self._truncated = True


def _stream_process_output(
    proc: subprocess.Popen, on_text: Callable[[str], None] | None = None
) -> None:
    assert proc.stdout is not None
    encoding = _process_output_encoding()
    decoder = _process_output_decoder(encoding)
    limiter = _ShellOutputLimiter(
        max_bytes=_SHELL_OUTPUT_MAX_BYTES,
        max_lines=_SHELL_OUTPUT_MAX_LINES,
        encoding=encoding,
    )
    while True:
        chunk = os.read(proc.stdout.fileno(), _SHELL_READ_CHUNK_BYTES)
        if not chunk:
            break
        text = decoder.decode(chunk)
        if text:
            limiter.write(text)
            if on_text is not None:
                on_text(text)
    tail = decoder.decode(b"", final=True)
    if tail:
        limiter.write(tail)
        if on_text is not None:
            on_text(tail)


class _BoundedTextCapture:
    def __init__(self, max_bytes: int, max_lines: int, encoding: str) -> None:
        self._remaining_bytes = max_bytes
        self._remaining_lines = max_lines
        self._encoding = encoding
        self._parts: list[str] = []

    def add(self, text: str) -> None:
        if self._remaining_bytes <= 0 or self._remaining_lines <= 0:
            return
        line_limited = _take_prefix_by_lines(text, self._remaining_lines)
        part = _take_prefix_by_encoded_bytes(
            line_limited, self._remaining_bytes, self._encoding
        )
        if not part:
            return
        self._parts.append(part)
        self._remaining_bytes -= len(part.encode(self._encoding, errors="replace"))
        self._remaining_lines -= part.count("\n")

    def text(self) -> str:
        return "".join(self._parts)


class _BoundedLineScanner:
    def __init__(self, max_chars: int, on_line: Callable[[str], None]) -> None:
        self._max_chars = max_chars
        self._on_line = on_line
        self._partial = ""

    def add(self, text: str) -> None:
        data = self._partial + text
        lines = data.splitlines(keepends=True)
        if not lines:
            return
        if lines[-1].endswith(("\n", "\r")):
            self._partial = ""
        else:
            self._partial = lines.pop()
        for line in lines:
            self._on_line(line)
        if len(self._partial) > self._max_chars:
            self._partial = self._partial[-self._max_chars :]

    def finish(self) -> None:
        if self._partial:
            self._on_line(self._partial)
            self._partial = ""


@line_magic("pip")
def _magic_pip(args: str) -> None:
    argv = shlex.split(args) if args else ["--help"]
    _emit_status("timeout-pause")
    try:
        _run_pip(argv, args)
    finally:
        _emit_status("timeout-resume")


def _has_pip() -> bool:
    import importlib.util

    importlib.invalidate_caches()
    try:
        return importlib.util.find_spec("pip") is not None
    except (ImportError, ValueError):
        return False


def _child_pids() -> dict[int, list[int]]:
    children: dict[int, list[int]] = {}
    if sys.platform.startswith("linux"):
        try:
            entries = os.listdir("/proc")
        except OSError:
            return children
        for entry in entries:
            if not entry.isdigit():
                continue
            try:
                with open(f"/proc/{entry}/stat", "rb") as stat:
                    ppid = int(stat.read().rsplit(b")", 1)[1].split()[1])
            except (OSError, ValueError, IndexError):
                continue
            children.setdefault(ppid, []).append(int(entry))
        return children
    try:
        listing = subprocess.run(
            ["/bin/ps" if os.path.exists("/bin/ps") else "ps", "-A", "-o", "pid=,ppid="],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=True,
        ).stdout
    except (OSError, subprocess.CalledProcessError):
        return children
    for line in listing.splitlines():
        fields = line.split()
        if len(fields) == 2:
            children.setdefault(int(fields[1]), []).append(int(fields[0]))
    return children


def _kill_process_tree(proc: subprocess.Popen) -> None:
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        proc.kill()
        proc.wait()
        return
    stopped: list[int] = []
    level = [proc.pid]
    while level:
        for pid in level:
            try:
                os.kill(pid, signal.SIGSTOP)
            except ProcessLookupError:
                continue
            stopped.append(pid)
        children = _child_pids()
        level = [child for pid in level for child in children.get(pid, ())]
    for pid in stopped:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    proc.wait()


def _run_installer(
    cmd: list[str],
    on_text: Callable[[str], None] | None = None,
    env: dict[str, str] | None = None,
) -> int:
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=env,
    )
    try:
        _stream_process_output(proc, on_text)
        return proc.wait()
    except BaseException:
        _kill_process_tree(proc)
        raise


def _run_pip(argv: list[str], args: str) -> None:
    uv = shutil.which("uv")
    use_uv = False
    if not _has_pip():
        code = _run_installer([sys.executable, "-m", "ensurepip"])
        if code != 0 or not _has_pip():
            if uv is not None:
                use_uv = True
            else:
                exit_code = code if code != 0 else 1
                sys.stderr.write(
                    f"%pip: {sys.executable} has no pip and ensurepip failed and `uv` is not on PATH.\n"
                )
                _emit_status("pip", args=args, installed=[], exit_code=exit_code)
                raise RuntimeError(
                    f"%pip failed (exit {exit_code}): pip and uv are unavailable"
                )

    installed_packages: list[str] = []

    def scan_pip_line(raw_line: str) -> None:
        m = re.search(r"Successfully installed\s+(.+)$", raw_line)
        if m:
            for token in m.group(1).split():
                pkg = token.rsplit("-", 1)[0]
                installed_packages.append(pkg.replace("_", "-"))
        m_uv = re.search(r"^\s*\+\s+([^\s=]+)==", raw_line)
        if m_uv:
            installed_packages.append(m_uv.group(1).replace("_", "-"))

    scanner = _BoundedLineScanner(_PIP_LINE_SCAN_CHARS, scan_pip_line)
    if use_uv and uv is not None:
        returncode = _run_installer(
            [uv, "pip", *argv],
            scanner.add,
            env={**os.environ, "UV_PYTHON": sys.executable},
        )
    else:
        returncode = _run_installer([sys.executable, "-m", "pip", *argv], scanner.add)
    scanner.finish()
    if installed_packages:
        import importlib

        importlib.invalidate_caches()
        prefixes = {pkg.lower().replace("-", "_") for pkg in installed_packages}
        for mod_name in list(sys.modules):
            head = mod_name.split(".", 1)[0].lower()
            if head in prefixes:
                sys.modules.pop(mod_name, None)
    _emit_status(
        "pip", args=args, installed=installed_packages, exit_code=returncode
    )
    if returncode != 0:
        raise RuntimeError(f"%pip exited with status {returncode}")


@line_magic("cd")
def _magic_cd(args: str) -> str:
    path = os.path.expanduser(args.strip()) or os.path.expanduser("~")
    os.chdir(path)
    cwd = os.getcwd()
    _emit_status("cd", path=cwd)
    return cwd


@line_magic("pwd")
def _magic_pwd(_args: str) -> str:
    cwd = os.getcwd()
    _emit_status("pwd", path=cwd)
    return cwd


@line_magic("ls")
def _magic_ls(args: str) -> list[str]:
    target = os.path.expanduser(args.strip()) or "."
    entries = sorted(os.listdir(target))
    _emit_status("ls", path=os.path.abspath(target), count=len(entries))
    return entries


@line_magic("env")
def _magic_env(args: str) -> Any:
    args = args.strip()
    if not args:
        return dict(sorted(os.environ.items()))
    if "=" in args:
        key, value = args.split("=", 1)
        os.environ[key.strip()] = value.strip()
        return value.strip()
    return os.environ.get(args)


@line_magic("set_env")
def _magic_set_env(args: str) -> str:
    parts = args.split(None, 1)
    if len(parts) != 2:
        raise ValueError("Usage: %set_env KEY VALUE")
    key, value = parts
    os.environ[key] = value
    return value


@line_magic("time")
def _magic_time(args: str) -> Any:
    start = time.perf_counter()
    result = eval(args, _STATE.user_ns)
    elapsed = time.perf_counter() - start
    sys.stdout.write(f"Wall time: {elapsed * 1000:.2f} ms\n")
    _emit_status("time", elapsed_ms=round(elapsed * 1000, 3))
    return result


@line_magic("timeit")
def _magic_timeit(args: str) -> None:
    import timeit as _timeit

    timer = _timeit.Timer(stmt=args, globals=_STATE.user_ns)
    iters, total = timer.autorange()
    per = total / iters
    sys.stdout.write(f"{iters} loops, best of 1: {per * 1e6:.2f} us per loop\n")
    _emit_status("timeit", loops=iters, total_ms=round(total * 1000, 3))


@line_magic("who")
def _magic_who(_args: str) -> list[str]:
    names = sorted(
        name
        for name, value in _STATE.user_ns.items()
        if not name.startswith("_")
        and not callable(value)
        or hasattr(value, "__class__")
    )
    return [n for n in names if not n.startswith("__")]


@line_magic("whos")
def _magic_whos(_args: str) -> list[tuple[str, str]]:
    rows = []
    for name in sorted(_STATE.user_ns):
        if name.startswith("__"):
            continue
        value = _STATE.user_ns[name]
        rows.append((name, type(value).__name__))
    return rows


@line_magic("reset")
def _magic_reset(_args: str) -> None:
    _STATE.user_ns.clear()
    _STATE.user_ns.update(
        {"__name__": "__main__", "__doc__": None, "__builtins__": builtins}
    )
    _install_builtins(_STATE.user_ns)
    _emit_status("reset")


@line_magic("load")
async def _magic_load(args: str) -> None:
    try:
        parts = shlex.split(args)
    except ValueError as exc:
        raise ValueError(f"Usage: %load <path> ({exc})") from exc
    if len(parts) != 1:
        raise ValueError("Usage: %load <path> (quote paths containing spaces)")
    path = Path(os.path.expanduser(parts[0])).resolve()
    source = path.read_text(encoding="utf-8")
    await _exec_source_async(
        transform_cell(source), _STATE.user_ns,
        filename=str(path), linecache_source=source,
    )


@line_magic("run")
def _magic_run(args: str) -> None:
    parts = shlex.split(args) if args else []
    if not parts:
        raise ValueError("Usage: %run <path>")
    target = os.path.expanduser(parts[0])
    saved_argv = sys.argv
    try:
        sys.argv = [target, *parts[1:]]
        result_ns = runpy.run_path(target, run_name="__main__")
    finally:
        sys.argv = saved_argv
    for name, value in result_ns.items():
        if name.startswith("__"):
            continue
        _STATE.user_ns[name] = value


def _resolve_bash() -> str:
    if os.name != "nt":
        return "/bin/bash"
    found = shutil.which("bash")
    if found:
        return found
    raise RuntimeError("%%bash requires a POSIX bash, but none was found.")


@cell_magic("bash")
def _magic_cell_bash(args: str, body: str) -> None:
    code = _run_shell_body(body, shell_arg=_resolve_bash())
    if code != 0:
        sys.stderr.write(f"%%bash: exit status {code}\n")


@cell_magic("capture")
def _magic_cell_capture(args: str, body: str) -> str:
    captured = io.StringIO()
    saved_stdout, saved_stderr = sys.stdout, sys.stderr
    sys.stdout = sys.stderr = captured
    try:
        _exec_source(body, _STATE.user_ns)
    finally:
        sys.stdout, sys.stderr = saved_stdout, saved_stderr
    text = captured.getvalue()
    name = args.strip()
    if name:
        _STATE.user_ns[name] = text
    return text


@cell_magic("timeit")
def _magic_cell_timeit(args: str, body: str) -> None:
    import timeit as _timeit

    timer = _timeit.Timer(stmt=body, globals=_STATE.user_ns)
    iters, total = timer.autorange()
    per = total / iters
    sys.stdout.write(f"{iters} loops, best of 1: {per * 1e6:.2f} us per loop\n")
    _emit_status("timeit", loops=iters, total_ms=round(total * 1000, 3))


@cell_magic("writefile")
def _magic_cell_writefile(args: str, body: str) -> str:
    path = Path(os.path.expanduser(args.strip()))
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")
    _emit_status("writefile", path=str(path), bytes=len(body))
    return str(path)


def _run_shell_body(body: str, *, shell_arg: str) -> int:
    proc = subprocess.Popen(
        [shell_arg, "-c", body],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    _stream_process_output(proc)
    proc.wait()
    return proc.returncode


def __omp_magic(name: str, args: str) -> Any:
    fn = _LINE_MAGICS.get(name)
    if fn is None:
        raise NameError(f"UsageError: Line magic function '%{name}' not found.")
    return fn(args)


async def __omp_magic_async(name: str, args: str) -> Any:
    result = __omp_magic(name, args)
    return await result if inspect.isawaitable(result) else result


def __omp_magic_cell(name: str, args: str, body: str) -> Any:
    fn = _CELL_MAGICS.get(name)
    if fn is None:
        raise NameError(f"UsageError: Cell magic function '%%{name}' not found.")
    return fn(args, body)


class _ShellResult(list):
    def __init__(self, lines: list[str], returncode: int) -> None:
        super().__init__(lines)
        self.returncode = returncode

    @property
    def n(self) -> str:
        return "\n".join(self)

    @property
    def s(self) -> str:
        return " ".join(self)


def __omp_shell(cmd: str) -> _ShellResult:
    proc = subprocess.Popen(
        cmd,
        shell=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    capture = _BoundedTextCapture(
        _SHELL_RESULT_CAPTURE_BYTES, _SHELL_OUTPUT_MAX_LINES, _process_output_encoding()
    )
    _stream_process_output(proc, capture.add)
    proc.wait()
    lines = [line for line in capture.text().splitlines()]
    return _ShellResult(lines, proc.returncode)


# ---------------------------------------------------------------------------
# Rich print: images and views for printed values
# ---------------------------------------------------------------------------

_REAL_PRINT = builtins.print
_PLAIN_TEXT_TYPES = frozenset({str, int, float, complex, bool, bytes, type(None)})
_JSON_VIEW_MIN_CHARS = 80
_JSON_VIEW_MAX_CHARS = 32 * 1024
_MAX_SAFE_JSON_INTEGER = (1 << 53) - 1
_JSON_TEXT_START_RE = re.compile(r"\s*[\[{]")


def _flush_stdout_proxy(rid: str) -> None:
    stream = sys.stdout
    if isinstance(stream, _StreamProxy):
        stream.flush_rid(rid)


def _emit_view(text: str, view: dict) -> None:
    rid = _CURRENT_RID.get()
    if rid is None:
        return
    _flush_stdout_proxy(rid)
    _emit({"type": "view", "id": rid, "text": text, "view": view})


def _emit_image(image: dict) -> None:
    rid = _CURRENT_RID.get()
    if rid is None:
        return
    _flush_stdout_proxy(rid)
    _emit({"type": "image", "id": rid, "image": image})


def _image_base64(data: Any) -> str | None:
    if isinstance(data, (bytes, bytearray, memoryview)):
        return base64.b64encode(bytes(data)).decode("ascii") if data else None
    if isinstance(data, str):
        return data or None
    return None


def _image_payload(value: Any) -> dict | None:
    if not isinstance(value, dict) or not isinstance(value.get("mimeType"), str):
        return None
    data = _image_base64(value.get("data"))
    if data is None:
        return None
    image = {"mimeType": value["mimeType"], "data": data}
    if "detail" in value:
        image["detail"] = value["detail"]
    return image


def _emit_image_dict(value: Any) -> bool:
    image = _image_payload(value)
    if image is None:
        return False
    _emit_image(image)
    return True


def _omp_image(value: Any) -> dict | None:
    if isinstance(value, dict) and value.get("type") == "image":
        return _image_payload(value)
    return None


def _is_matplotlib_figure(value: Any) -> bool:
    figure_module = sys.modules.get("matplotlib.figure")
    figure_cls = getattr(figure_module, "Figure", None)
    if isinstance(figure_cls, type) and isinstance(value, figure_cls):
        return True
    value_type = type(value)
    return (
        value_type.__module__ == "matplotlib.figure" and value_type.__name__ == "Figure"
    )


def _png_payload(save: Callable[[io.BytesIO], Any]) -> dict:
    buf = io.BytesIO()
    save(buf)
    return {"mimeType": "image/png", "data": base64.b64encode(buf.getvalue()).decode("ascii")}


def _value_image(value: Any) -> dict | None:
    if _is_matplotlib_figure(value):
        image = _png_payload(lambda buf: value.savefig(buf, format="png", bbox_inches="tight"))
        shown = _CURRENT_DISPLAYED_MATPLOTLIB_FIGURE_IDS.get()
        if shown is not None:
            shown.add(id(value))
        return image
    pil_image = getattr(sys.modules.get("PIL.Image"), "Image", None)
    if isinstance(pil_image, type) and isinstance(value, pil_image):
        try:
            return _png_payload(lambda buf: value.save(buf, format="PNG"))
        except Exception:
            pass
    for attr, mime in (("_repr_png_", "image/png"), ("_repr_jpeg_", "image/jpeg")):
        repr_fn = getattr(value, attr, None)
        if not callable(repr_fn):
            continue
        data = repr_fn()
        if isinstance(data, tuple):
            data = data[0] if data else None
        encoded = _image_base64(data)
        if encoded is not None:
            return {"mimeType": mime, "data": encoded}
    return None


def _markdown_source(value: Any) -> str | None:
    repr_fn = getattr(value, "_repr_markdown_", None)
    if not callable(repr_fn):
        return None
    data = repr_fn()
    if isinstance(data, tuple):
        data = data[0] if data else None
    return data if isinstance(data, str) else None


def _json_safe(value: Any, active: set[int] | None = None) -> Any:
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return str(value) if abs(value) > _MAX_SAFE_JSON_INTEGER else int(value)
    if isinstance(value, float):
        return float(value) if math.isfinite(value) else str(value)
    if isinstance(value, (dict, list, tuple)):
        if active is None:
            active = set()
        marker = id(value)
        if marker in active:
            return "{...}" if isinstance(value, dict) else "[...]"
        active.add(marker)
        try:
            if isinstance(value, dict):
                return {str(key): _json_safe(item, active) for key, item in value.items()}
            return [_json_safe(item, active) for item in value]
        finally:
            active.discard(marker)
    try:
        return str(value)
    except Exception:
        return f"<unprintable {type(value).__name__}>"


def _json_view_sized(text: str) -> bool:
    return (len(text) > _JSON_VIEW_MIN_CHARS or "\n" in text) and len(text) <= _JSON_VIEW_MAX_CHARS


def _json_view(value: Any, text: str) -> dict | None:
    base = next((cls for cls in (dict, list, tuple) if isinstance(value, cls)), None)
    if base is None:
        return None
    value_type = type(value)
    if value_type.__repr__ is not base.__repr__ or value_type.__str__ is not base.__str__:
        return None
    if not _json_view_sized(text):
        return None
    return {"kind": "json", "value": _json_safe(value)}


def _json_text_view(value: str, text: str) -> dict | None:
    if not _json_view_sized(text) or not _JSON_TEXT_START_RE.match(value):
        return None
    return {"kind": "json", "value": _json_safe(json.loads(value))}


def _guarded(fn: Callable[..., Any], *args: Any) -> Any:
    try:
        return fn(*args)
    except Exception:
        return None


def _rich_value(value: Any, to_text: Callable[[Any], str]) -> tuple[str, list[tuple[str, dict]]]:
    if type(value) is str:
        text = to_text(value)
        view = _guarded(_json_text_view, value, text)
        return text, [] if view is None else [("view", view)]
    if type(value) in _PLAIN_TEXT_TYPES:
        return to_text(value), []
    image = _omp_image(value)
    if image is not None:
        return f"<image {image['mimeType']}>", [("image", image)]
    if not isinstance(value, type):
        image = _guarded(_value_image, value)
        if image is not None:
            return to_text(value), [("image", image)]
        markdown = _guarded(_markdown_source, value)
        if markdown is not None:
            return markdown, [("view", {"kind": "markdown", "text": markdown})]
    text = to_text(value)
    view = _guarded(_json_view, value, text)
    return text, [] if view is None else [("view", view)]


def _emit_rich(text: str, parts: list[tuple[str, dict]]) -> None:
    for kind, payload in parts:
        if kind == "image":
            _emit_image(payload)
        else:
            _emit_view(text, payload)


def _is_cell_stdout(stream: Any) -> bool:
    return (
        isinstance(stream, _StreamProxy)
        and stream._kind == "stdout"
        and _CURRENT_RID.get() is not None
    )


@functools.wraps(_REAL_PRINT)
def _rich_print(
    *args: Any,
    sep: str | None = " ",
    end: str | None = "\n",
    file: Any = None,
    flush: bool = False,
) -> None:
    if not _is_cell_stdout(sys.stdout if file is None else file):
        _REAL_PRINT(*args, sep=sep, end=end, file=file, flush=flush)
        return
    rendered = [_rich_value(arg, str) for arg in args]
    _REAL_PRINT(*(text for text, _ in rendered), sep=sep, end=end, file=file, flush=flush)
    for text, parts in rendered:
        _emit_rich(text, parts)


builtins.print = _rich_print


def _echo_value(value: Any) -> None:
    text, parts = _rich_value(value, repr)
    stream = sys.stdout
    stream.write(f"{text}\n")
    if _is_cell_stdout(stream):
        _emit_rich(text, parts)


# ---------------------------------------------------------------------------
# Matplotlib post-cell flush
# ---------------------------------------------------------------------------


def _flush_matplotlib_figures() -> None:
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None:
        return
    try:
        fignums = list(plt.get_fignums())
    except Exception:
        return
    for num in fignums:
        try:
            fig = plt.figure(num)
            if id(fig) in (_CURRENT_DISPLAYED_MATPLOTLIB_FIGURE_IDS.get() or set()):
                plt.close(fig)
                continue
            _emit_image(
                _png_payload(lambda buf: fig.savefig(buf, format="png", bbox_inches="tight"))
            )
            plt.close(fig)
        except Exception:
            continue


os.environ.setdefault("MPLBACKEND", "Agg")


# ---------------------------------------------------------------------------
# Builtin injection
# ---------------------------------------------------------------------------

_SYNC_HELPERS: dict[str, Callable[..., Any]] = {}


def _register_sync_helpers(*helpers: Callable[..., Any]) -> None:
    for helper in helpers:
        _SYNC_HELPERS[helper.__name__] = helper


def _install_builtins(ns: dict) -> None:
    ns["__omp_emit_status"] = _emit_status
    ns["__omp_register_sync_helpers"] = _register_sync_helpers
    ns["__omp_emit_image"] = _emit_image_dict
    ns["__omp_magic"] = __omp_magic
    ns["__omp_magic_async"] = __omp_magic_async
    ns["__omp_magic_cell"] = __omp_magic_cell
    ns["__omp_shell"] = __omp_shell
    ns["__omp_current_run_id__"] = lambda: _CURRENT_RID.get() or _STATE.capture_rid


_install_builtins(_STATE.user_ns)


# ---------------------------------------------------------------------------
# Source execution
# ---------------------------------------------------------------------------

_TLA_FLAG = getattr(ast, "PyCF_ALLOW_TOP_LEVEL_AWAIT", 0x2000)


def _await_sync(coro) -> Any:
    try:
        running_loop = asyncio.get_running_loop()
    except RuntimeError:
        running_loop = None
    if running_loop is not None and running_loop.is_running():
        raise RuntimeError("top-level await is not supported from synchronous magic execution")
    return asyncio.run(coro)


def _run_compiled_sync(code, ns: dict, *, want_value: bool) -> Any:
    if code.co_flags & inspect.CO_COROUTINE:
        result = _await_sync(eval(code, ns))
        return result if want_value else None
    if want_value:
        return eval(code, ns)
    exec(code, ns)
    return None


async def _run_compiled_async(code, ns: dict, *, want_value: bool) -> Any:
    if code.co_flags & inspect.CO_COROUTINE:
        result = await eval(code, ns)
        return result if want_value else None
    if want_value:
        return eval(code, ns)
    exec(code, ns)
    return None


def _cell_bound_names(module: ast.Module) -> set[str]:
    names: set[str] = set()
    for node in ast.walk(module):
        if isinstance(node, ast.Name):
            if isinstance(node.ctx, (ast.Store, ast.Del)):
                names.add(node.id)
        elif isinstance(node, ast.alias):
            names.add(node.asname or node.name.partition(".")[0])
        elif isinstance(node, ast.arg):
            names.add(node.arg)
        else:
            for attr in ("name", "rest"):
                value = getattr(node, attr, None)
                if isinstance(value, str):
                    names.add(value)
    return names


class _SyncHelperAwaitStripper(ast.NodeTransformer):
    def __init__(self, names: frozenset[str]) -> None:
        self._names = names

    def visit_Await(self, node: ast.Await) -> ast.AST:
        self.generic_visit(node)
        call = node.value
        if isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id in self._names:
            return call
        return node


def _compile_source(
    source: str, ns: dict, filename: str = "<cell>"
) -> tuple[Any, Any | None, bool]:
    module = ast.parse(source, filename, "exec")
    bound = _cell_bound_names(module)
    if "*" not in bound:
        sync = frozenset(
            name
            for name, helper in _SYNC_HELPERS.items()
            if name not in bound and ns.get(name) is helper
        )
        if sync:
            module = _SyncHelperAwaitStripper(sync).visit(module)
    ast.fix_missing_locations(module)
    if not module.body:
        return None, None, False

    last = module.body[-1]
    if isinstance(last, ast.Expr):
        body_module = ast.Module(body=module.body[:-1], type_ignores=[])
        expr_module = ast.Expression(body=last.value)
        ast.copy_location(expr_module, last)
        body_code = compile(body_module, filename, "exec", flags=_TLA_FLAG)
        expr_code = compile(expr_module, filename, "eval", flags=_TLA_FLAG)
        return body_code, expr_code, True

    return compile(module, filename, "exec", flags=_TLA_FLAG), None, False


def _prepare_file_source(
    source: str, ns: dict, filename: str, linecache_source: str | None
) -> None:
    display_source = source if linecache_source is None else linecache_source
    lines = display_source.splitlines(keepends=True)
    if display_source and (not lines or not lines[-1].endswith(("\n", "\r"))):
        lines[-1] += "\n"
    linecache.cache[filename] = (len(display_source), None, lines, filename)
    if not (filename.startswith("<") and filename.endswith(">")):
        ns["__file__"] = filename
        script_dir = os.path.dirname(filename)
        if script_dir:
            try:
                sys.path.remove(script_dir)
            except ValueError:
                pass
            sys.path.insert(0, script_dir)


def _exec_source(source: str, ns: dict) -> None:
    body_code, expr_code, has_expr = _compile_source(source, ns)
    if body_code is None:
        return
    _run_compiled_sync(body_code, ns, want_value=False)
    if has_expr and expr_code is not None:
        value = _run_compiled_sync(expr_code, ns, want_value=True)
        if value is not None:
            _echo_value(value)


async def _exec_source_async(
    source: str,
    ns: dict,
    *,
    filename: str = "<cell>",
    linecache_source: str | None = None,
) -> None:
    body_code, expr_code, has_expr = _compile_source(source, ns, filename)
    _prepare_file_source(source, ns, filename, linecache_source)
    if body_code is None:
        return
    await _run_compiled_async(body_code, ns, want_value=False)
    if has_expr and expr_code is not None:
        value = await _run_compiled_async(expr_code, ns, want_value=True)
        if value is not None:
            _echo_value(value)


# ---------------------------------------------------------------------------
# Signal handling
# ---------------------------------------------------------------------------


def _install_idle_sigint() -> None:
    try:
        signal.signal(signal.SIGINT, signal.SIG_IGN)
    except (OSError, ValueError):
        pass


def _exec_sigint_handler(signum: int, frame: Any) -> None:
    loop = _STATE.loop
    if loop is None:
        raise KeyboardInterrupt
    current = asyncio.current_task(loop)
    running = (
        next((rid for rid, task in _STATE.executing_tasks.items() if task is current), None)
        if current is not None
        else None
    )
    if running is not None and (not _STATE.targeted_interrupts or running in _STATE.interrupt_ids):
        _STATE.interrupt_ids.discard(running)
        raise KeyboardInterrupt
    _cancel_parked_cells()


def _cancel_parked_cells() -> None:
    for rid, task in list(_STATE.executing_tasks.items()):
        if task is None:
            continue
        if _STATE.targeted_interrupts and rid not in _STATE.interrupt_ids:
            continue
        _STATE.interrupt_ids.discard(rid)
        _STATE.interrupted_tasks.add(task)
        task.cancel()


def _request_interrupt(loop: asyncio.AbstractEventLoop, rid: str) -> None:
    if rid not in _STATE.executing_tasks:
        return
    _STATE.interrupt_ids.add(rid)
    if rid not in _STATE.executing_tasks:
        _STATE.interrupt_ids.discard(rid)
        return
    task = _STATE.executing_tasks.get(rid)
    if task is None:
        return
    loop.call_soon_threadsafe(_cancel_parked_cells)
    signal.pthread_kill(threading.main_thread().ident, signal.SIGINT)


def _install_exec_sigint() -> None:
    try:
        signal.signal(signal.SIGINT, _exec_sigint_handler)
    except (OSError, ValueError):
        pass


def _begin_exec_sigint() -> None:
    _STATE.active_executions += 1
    _install_exec_sigint()


def _end_exec_sigint() -> None:
    if _STATE.active_executions > 0:
        _STATE.active_executions -= 1
    if _STATE.active_executions == 0:
        _install_idle_sigint()


_MANAGED_ENV_KEYS = (
    "PI_TOOL_BRIDGE_URL",
    "PI_TOOL_BRIDGE_TOKEN",
    "PI_TOOL_BRIDGE_SESSION",
    "PI_EVAL_LOCAL_ROOTS",
)


def _apply_request_runtime(req: dict, rid: str) -> None:
    cwd = req.get("cwd")
    if isinstance(cwd, str) and cwd:
        try:
            os.chdir(cwd)
        except OSError as exc:
            try:
                fallback = os.getcwd()
            except OSError:
                fallback = os.path.expanduser("~")
                os.chdir(fallback)
            _emit(
                {
                    "type": "stderr",
                    "id": rid,
                    "data": f"Warning: session cwd {cwd} is unavailable ({exc.strerror or exc}); this cell runs in {fallback}\n",
                }
            )
            cwd = None
    if isinstance(cwd, str) and cwd:
        try:
            sys.path.remove(cwd)
        except ValueError:
            pass
        sys.path.insert(0, cwd)

    env = req.get("env")
    if isinstance(env, dict):
        for key in _MANAGED_ENV_KEYS:
            value = env.get(key)
            if isinstance(value, str):
                os.environ[key] = value
            elif value is None:
                os.environ.pop(key, None)


def _start_parent_watchdog() -> None:
    if os.name != "posix":
        return
    original_ppid = os.getppid()
    if original_ppid <= 1:
        return

    def watch() -> None:
        while True:
            try:
                if os.getppid() != original_ppid:
                    os._exit(0)
            except Exception:
                return
            time.sleep(10)

    thread = threading.Thread(target=watch, name="omp-parent-watchdog", daemon=True)
    thread.start()


# ---------------------------------------------------------------------------
# Request dispatch
# ---------------------------------------------------------------------------


async def _handle_request_async(req: dict) -> None:
    rid = str(req.get("id"))
    token = _CURRENT_RID.set(rid)
    displayed_matplotlib_token = _CURRENT_DISPLAYED_MATPLOTLIB_FIGURE_IDS.set(set())
    _STATE.capture_rid = rid
    _STATE.user_ns["__omp_run_id__"] = rid
    _STATE.execution_count += 1
    execution_count = _STATE.execution_count
    _emit({"type": "started", "id": rid})

    status: str = "ok"
    cancelled = False
    filename = f"<cell-{execution_count}>"

    try:
        try:
            _apply_request_runtime(req, rid)
            source = req.get("code", "")
            requested_filename = req.get("filename")
            if isinstance(requested_filename, str) and requested_filename:
                filename = requested_filename
            transformed = transform_cell(source)
        except SyntaxError as exc:
            _emit_error(rid, exc, source_filename=filename)
            _emit(
                {
                    "type": "done",
                    "id": rid,
                    "status": "error",
                    "executionCount": execution_count,
                    "cancelled": False,
                }
            )
            return
        except BaseException as exc:
            _emit_error(rid, exc)
            _emit(
                {
                    "type": "done",
                    "id": rid,
                    "status": "error",
                    "executionCount": execution_count,
                    "cancelled": False,
                }
            )
            return

        _begin_exec_sigint()
        task = asyncio.current_task()
        _STATE.executing_tasks[rid] = task
        try:
            if rid in _STATE.interrupt_ids:
                _STATE.interrupt_ids.discard(rid)
                raise KeyboardInterrupt
            await _exec_source_async(
                transformed,
                _STATE.user_ns,
                filename=filename,
                linecache_source=source,
            )
        except KeyboardInterrupt:
            cancelled = True
            status = "error"
            _emit_error(rid, KeyboardInterrupt("Execution interrupted"))
        except asyncio.CancelledError as exc:
            status = "error"
            cancelled = task in _STATE.interrupted_tasks
            _emit_error(rid, KeyboardInterrupt("Execution interrupted") if cancelled else exc)
        except SystemExit as exc:
            status = "error"
            _emit_error(rid, exc)
        except BaseException as exc:
            status = "error"
            _emit_error(rid, exc, source_filename=filename)
        finally:
            _STATE.executing_tasks.pop(rid, None)
            _STATE.interrupt_ids.discard(rid)
            if task in _STATE.interrupted_tasks:
                _STATE.interrupted_tasks.discard(task)
                uncancel = getattr(task, "uncancel", None)
                if uncancel is not None:
                    while uncancel():
                        pass
            _end_exec_sigint()
            try:
                _flush_matplotlib_figures()
            except Exception:
                pass

        _flush_stream_proxies(rid)
        _emit(
            {
                "type": "done",
                "id": rid,
                "status": status,
                "executionCount": execution_count,
                "cancelled": cancelled,
            }
        )
    finally:
        _STATE.executing_tasks.pop(rid, None)
        _STATE.interrupt_ids.discard(rid)
        if _STATE.capture_rid == rid:
            _STATE.capture_rid = None
        _flush_stream_proxies(rid)
        _CURRENT_RID.reset(token)
        _CURRENT_DISPLAYED_MATPLOTLIB_FIGURE_IDS.reset(displayed_matplotlib_token)


def _emit_error(rid: str, exc: BaseException, source_filename: str | None = None) -> None:
    if isinstance(exc, SyntaxError) and source_filename is not None and exc.filename == source_filename:
        tb_lines = traceback.format_exception_only(type(exc), exc)
    else:
        formatted = traceback.TracebackException.from_exception(exc)
        user_frames = [frame for frame in formatted.stack if frame.filename != __file__]
        if user_frames:
            formatted.stack = traceback.StackSummary.from_list(user_frames)
        tb_lines = list(formatted.format())
    if isinstance(exc, ModuleNotFoundError) and exc.name:
        tb_lines.append(
            f"Install the distribution that provides module {exc.name!r} with "
            "`%pip install <distribution-name>` in eval."
        )
    _emit(
        {
            "type": "error",
            "id": rid,
            "ename": type(exc).__name__,
            "evalue": str(exc),
            "traceback": [line.rstrip("\n") for line in tb_lines],
        }
    )


def _parse_request(line: str) -> dict | None:
    try:
        return json.loads(line)
    except json.JSONDecodeError as exc:
        _emit(
            {
                "type": "error",
                "id": "",
                "ename": "ProtocolError",
                "evalue": f"Invalid JSON request: {exc}",
                "traceback": [],
            }
        )
        return None


def _read_stdin(loop: asyncio.AbstractEventLoop, queue: asyncio.Queue, stdin) -> None:
    for raw_line in stdin:
        line = raw_line.strip()
        if not line:
            continue
        req = _parse_request(line)
        if req is None:
            continue
        if req.get("type") == "interrupt":
            _request_interrupt(loop, str(req.get("id")))
            continue
        if req.get("type") != "exit":
            _STATE.executing_tasks[str(req.get("id"))] = None
        loop.call_soon_threadsafe(queue.put_nowait, req)
    loop.call_soon_threadsafe(queue.put_nowait, {"type": "exit"})


async def _serve_posix(loop: asyncio.AbstractEventLoop, stdin) -> None:
    queue: asyncio.Queue = asyncio.Queue()
    _STATE.targeted_interrupts = True
    reader = threading.Thread(
        target=_read_stdin,
        args=(loop, queue, stdin),
        name="omp-stdin-reader",
        daemon=True,
    )
    reader.start()

    tasks: set[asyncio.Task] = set()

    def _task_done(task: asyncio.Task) -> None:
        tasks.discard(task)
        try:
            exc = task.exception()
        except asyncio.CancelledError:
            return
        if exc is not None:
            _emit_error("", exc)

    try:
        while True:
            req = await queue.get()
            if req.get("type") == "exit":
                break
            task = asyncio.create_task(_handle_request_async(req))
            tasks.add(task)
            task.add_done_callback(_task_done)
    finally:
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        _STATE.executing_tasks.clear()
        _STATE.interrupt_ids.clear()


async def _serve_windows(loop: asyncio.AbstractEventLoop, stdin) -> None:
    while True:
        raw_line = await loop.run_in_executor(None, stdin.readline)
        if not raw_line:
            break
        line = raw_line.strip()
        if not line:
            continue
        req = _parse_request(line)
        if req is None:
            continue
        if req.get("type") == "exit":
            break
        if req.get("type") == "interrupt":
            continue
        try:
            await _handle_request_async(req)
        except asyncio.CancelledError:
            raise
        except BaseException as exc:
            _emit_error(str(req.get("id", "")), exc)


async def _main_async() -> None:
    sys.stdout = _StreamProxy("stdout")
    sys.stderr = _StreamProxy("stderr")
    _install_idle_sigint()
    _start_parent_watchdog()
    _start_capture_drain()

    stdin = _CONTROL_IN
    if stdin is None:
        return

    loop = asyncio.get_running_loop()
    _STATE.loop = loop

    if os.name == "nt":
        await _serve_windows(loop, stdin)
    else:
        await _serve_posix(loop, stdin)


def main() -> None:
    asyncio.run(_main_async())


if __name__ == "__main__":
    main()
