#!/usr/bin/env python3
"""Zero-dependency stdio MCP server exposing a read-only Codex reviewer."""

from __future__ import annotations

import concurrent.futures
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable


def _resolve_codex_bin() -> str:
    env_bin = os.environ.get("CODEX_BIN")
    if env_bin:
        return os.path.expanduser(env_bin)
    found = shutil.which("codex")
    if found:
        return found
    for cand in (
        Path.home() / ".local" / "bin" / "codex",
        Path("/opt/homebrew/bin/codex"),
        Path("/usr/local/bin/codex"),
    ):
        if cand.is_file():
            return str(cand)
    return "codex"


def _parse_optional_timeout(env_name: str, default: float | None = None) -> float | None:
    raw = os.environ.get(env_name, "").strip()
    if not raw:
        return default
    val = float(raw)
    return val if val > 0 else None


CODEX_BIN = _resolve_codex_bin()
DEFAULT_MODEL = os.environ.get("REVIEWER_MODEL", "gpt-6.2-sol")
DEFAULT_EFFORT = os.environ.get("REVIEWER_EFFORT", "medium")
# No subprocess timeout by default: wait until codex explicitly exits.
DEFAULT_TIMEOUT: float | None = _parse_optional_timeout("REVIEWER_TIMEOUT_SECONDS", None)
# Per-MCP-call wait budget (stays safely below Antigravity's 3m MCP client timeout).
MAX_WAIT_SLICE: float = 150.0
DEFAULT_WAIT_SLICE: float = min(_parse_optional_timeout("REVIEWER_WAIT_SECONDS", 120.0) or 120.0, MAX_WAIT_SLICE)
PROMPT_PATH = Path(__file__).with_name("reviewer_prompt.md")

# Isolate reviewer sessions from Codex cross-session memory, goals, apps, plugins, hooks, and host skills.
ISOLATION_FLAGS = [
    "--ignore-user-config",
    "--ignore-rules",
    "-c",
    "memories.use_memories=false",
    "-c",
    "memories.generate_memories=false",
    "--disable",
    "memories",
    "--disable",
    "goals",
    "--disable",
    "apps",
    "--disable",
    "plugins",
    "--disable",
    "skill_search",
    "--disable",
    "hooks",
    "--enable",
    "skip_host_skill_discovery",
]

WRITE_LOCK = threading.Lock()
JOBS_LOCK = threading.Lock()


def _terminate_proc(proc: subprocess.Popen[str]) -> None:
    if proc.poll() is not None:
        return
    try:
        if os.name != "nt":
            os.killpg(proc.pid, signal.SIGTERM)
        else:
            proc.terminate()
    except OSError:
        pass


def _kill_proc(proc: subprocess.Popen[str]) -> None:
    if proc.poll() is not None:
        return
    try:
        if os.name != "nt":
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except OSError:
        pass


@dataclass
class ReviewJob:
    job_id: str
    kind: str
    started_at: float = field(default_factory=time.monotonic)
    done: threading.Event = field(default_factory=threading.Event)
    cancelled: threading.Event = field(default_factory=threading.Event)
    procs: set[subprocess.Popen[str]] = field(default_factory=set)
    proc_lock: threading.Lock = field(default_factory=threading.Lock)
    result: dict[str, Any] | None = None
    error: Exception | None = None

    def register_proc(self, proc: subprocess.Popen[str]) -> bool:
        with self.proc_lock:
            if self.cancelled.is_set():
                _terminate_proc(proc)
                return False
            self.procs.add(proc)
            return True

    def unregister_proc(self, proc: subprocess.Popen[str]) -> None:
        with self.proc_lock:
            self.procs.discard(proc)

    def cancel(self) -> int:
        with self.proc_lock:
            self.cancelled.set()
            active = [p for p in self.procs if p.poll() is None]
        for proc in active:
            _terminate_proc(proc)
        deadline = time.monotonic() + 1.5
        for proc in active:
            remaining = max(0.0, deadline - time.monotonic())
            try:
                proc.wait(timeout=remaining)
            except subprocess.TimeoutExpired:
                _kill_proc(proc)
        return len(active)


JOBS: dict[str, ReviewJob] = {}


def start_job(
    kind: str,
    fn: Callable[[ReviewJob], dict[str, Any]],
    *,
    wait: bool = False,
    wait_seconds: float | None = None,
    meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    job_id = uuid.uuid4().hex[:12]
    job = ReviewJob(job_id=job_id, kind=kind)
    with JOBS_LOCK:
        JOBS[job_id] = job

    def _runner() -> None:
        try:
            job.result = fn(job)
        except Exception as exc:
            job.error = exc
        finally:
            job.done.set()

    t = threading.Thread(target=_runner, daemon=True)
    t.start()
    if wait:
        return wait_job(job_id, wait_seconds)
    out: dict[str, Any] = {
        "status": "running",
        "job_id": job_id,
        "kind": kind,
        "elapsed_seconds": 0,
        "message": (
            f"Reviewer job {job_id} started asynchronously. "
            "Call reviewer_wait(job_id) when ready to collect results, or reviewer_cancel(job_id) to abort."
        ),
    }
    if meta:
        out.update(meta)
    return out


def wait_job(job_id: str, wait_seconds: float | None = None) -> dict[str, Any]:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
    if job is None:
        raise ValueError(f"Unknown or already completed job_id: {job_id}")

    slice_sec = DEFAULT_WAIT_SLICE
    if wait_seconds is not None:
        slice_sec = max(0.0, min(float(wait_seconds), MAX_WAIT_SLICE))

    if not job.done.wait(timeout=slice_sec):
        elapsed = int(round(time.monotonic() - job.started_at))
        return {
            "status": "running",
            "job_id": job_id,
            "kind": job.kind,
            "elapsed_seconds": elapsed,
            "message": (
                f"Reviewer job {job_id} is still running ({elapsed}s elapsed). "
                "Call reviewer_wait(job_id) to keep waiting, or reviewer_cancel(job_id) to abort."
            ),
        }

    with JOBS_LOCK:
        JOBS.pop(job_id, None)
    if job.cancelled.is_set():
        return {"status": "cancelled", "job_id": job_id, "kind": job.kind}
    if job.error is not None:
        raise job.error
    assert job.result is not None
    return job.result


def cancel_job(job_id: str) -> dict[str, Any]:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
    if job is None:
        return {"cancelled": False, "job_id": job_id, "reason": "not found or already completed"}
    if job.done.is_set():
        with JOBS_LOCK:
            JOBS.pop(job_id, None)
        return {"cancelled": False, "job_id": job_id, "reason": "already completed"}
    killed = job.cancel()
    with JOBS_LOCK:
        JOBS.pop(job_id, None)
    return {
        "cancelled": True,
        "job_id": job_id,
        "kind": job.kind,
        "killed_processes": killed,
    }


def send_json(payload: dict[str, Any]) -> None:
    line = json.dumps(payload, ensure_ascii=False)
    with WRITE_LOCK:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def send_result(req_id: Any, result: dict[str, Any]) -> None:
    send_json({"jsonrpc": "2.0", "id": req_id, "result": result})


def send_error(req_id: Any, code: int, message: str) -> None:
    send_json({"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}})


def extract_user_history(transcript_path: str, limit: int = 8) -> str:
    """Extract the last `limit` unique USER_INPUT turns from Antigravity's transcript.jsonl."""
    path = Path(transcript_path)
    if not path.is_file():
        return ""

    by_step: dict[int, str] = {}
    order: list[int] = []
    try:
        with path.open("r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if obj.get("type") != "USER_INPUT":
                    continue
                step = obj.get("step_index")
                content = obj.get("content")
                if not isinstance(content, str) or not content.strip():
                    continue
                # Extract clean user request text when wrapped in <USER_REQUEST> tags.
                m = re.search(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", content, re.DOTALL)
                clean = m.group(1).strip() if m else content.strip()
                if not clean:
                    continue
                if isinstance(step, int):
                    if step not in by_step:
                        order.append(step)
                    by_step[step] = clean
                else:
                    idx = -(len(order) + 1)
                    order.append(idx)
                    by_step[idx] = clean
    except OSError:
        return ""

    recent = [by_step[k] for k in order[-limit:]]
    if not recent:
        return ""
    lines = [f"[Turn {i}] {text}" for i, text in enumerate(recent, 1)]
    return "\n\n".join(lines)


def parse_codex_jsonl(stdout: str) -> tuple[str | None, str]:
    """Extract session/thread ID and fallback assistant reply from `codex exec --json` output."""
    session_id: str | None = None
    last_message = ""
    for raw_line in stdout.splitlines():
        raw_line = raw_line.strip()
        if not raw_line.startswith("{"):
            continue
        try:
            ev = json.loads(raw_line)
        except json.JSONDecodeError:
            continue
        if not session_id:
            for key in ("thread_id", "session_id", "conversation_id"):
                val = ev.get(key)
                if isinstance(val, str) and val:
                    session_id = val
                    break
            if not session_id and isinstance(ev.get("thread"), dict):
                val = ev["thread"].get("id")
                if isinstance(val, str) and val:
                    session_id = val
        # Capture final agent_message item text as fallback if -o file is empty.
        item = ev.get("item")
        if isinstance(item, dict) and item.get("type") in ("agent_message", "message"):
            text = item.get("text")
            if isinstance(text, str) and text.strip():
                last_message = text
    return session_id, last_message


def run_codex(
    cmd: list[str],
    prompt: str,
    cwd: str | None = None,
    job: ReviewJob | None = None,
) -> dict[str, Any]:
    if job is not None and job.cancelled.is_set():
        raise RuntimeError("Reviewer job was cancelled.")
    with tempfile.NamedTemporaryFile(prefix="codex-reviewer-", suffix=".md", delete=False) as tf:
        out_path = tf.name
    proc: subprocess.Popen[str] | None = None
    try:
        json_idx = cmd.index("--json") + 1
        full_cmd = cmd[:json_idx] + ["-o", out_path] + cmd[json_idx:]
        proc = subprocess.Popen(
            full_cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=cwd,
            start_new_session=(os.name != "nt"),
        )
        if job is not None and not job.register_proc(proc):
            try:
                proc.communicate(timeout=1.0)
            except Exception:
                _kill_proc(proc)
            raise RuntimeError("Reviewer job was cancelled.")
        try:
            stdout, stderr = proc.communicate(input=prompt, timeout=DEFAULT_TIMEOUT)
        except subprocess.TimeoutExpired:
            _kill_proc(proc)
            proc.communicate()
            raise

        if job is not None and job.cancelled.is_set():
            raise RuntimeError("Reviewer job was cancelled.")

        session_id, fallback_reply = parse_codex_jsonl(stdout)
        reply = ""
        try:
            reply = Path(out_path).read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            pass
        if not reply:
            reply = fallback_reply.strip()

        if proc.returncode != 0 and not reply:
            err_detail = (stderr or stdout).strip()[-2000:]
            raise RuntimeError(f"codex exited with code {proc.returncode}: {err_detail}")

        result: dict[str, Any] = {
            "session_id": session_id,
            "reply": reply,
        }
        if proc.returncode != 0:
            result["warning"] = f"codex exited with code {proc.returncode}"
        return result
    finally:
        if job is not None and proc is not None:
            job.unregister_proc(proc)
        try:
            os.unlink(out_path)
        except OSError:
            pass


def _prepare_reviewer_start(args: dict[str, Any]) -> tuple[list[str], str, str, str]:
    cwd = args.get("cwd")
    packet = args.get("packet")
    if not isinstance(cwd, str) or not cwd.strip():
        raise ValueError("`cwd` is required and must be a non-empty directory path.")
    if not Path(cwd).is_dir():
        raise ValueError(f"`cwd` does not exist or is not a directory: {cwd}")
    if not isinstance(packet, str) or not packet.strip():
        raise ValueError("`packet` is required and must be non-empty.")

    effort = args.get("effort") or DEFAULT_EFFORT
    mode = args.get("mode")
    transcript_path = args.get("transcript_path")

    system_prompt = PROMPT_PATH.read_text(encoding="utf-8").strip()
    sections = [system_prompt]
    if isinstance(mode, str) and mode.strip():
        sections.append(f"<requested_mode>{mode.strip()}</requested_mode>")
    if isinstance(transcript_path, str) and transcript_path.strip():
        history = extract_user_history(transcript_path.strip())
        if history:
            sections.append(f"<user_history>\n{history}\n</user_history>")
    sections.append(f"<assignment_packet>\n{packet.strip()}\n</assignment_packet>")
    full_prompt = "\n\n".join(sections)

    cmd = [
        CODEX_BIN,
        "exec",
        "-m",
        DEFAULT_MODEL,
        "-c",
        f'model_reasoning_effort="{effort}"',
        "-s",
        "read-only",
        "-C",
        cwd,
        "--skip-git-repo-check",
        *ISOLATION_FLAGS,
        "--json",
        "-",
    ]
    return cmd, full_prompt, cwd, effort


def _exec_reviewer_start(
    cmd: list[str],
    full_prompt: str,
    cwd: str,
    effort: str,
    job: ReviewJob | None = None,
) -> dict[str, Any]:
    res = run_codex(cmd, full_prompt, cwd=cwd, job=job)
    res["model"] = DEFAULT_MODEL
    res["effort"] = effort
    return res


def _parse_wait_args(args: dict[str, Any]) -> tuple[bool, float | None]:
    wait = args.get("wait", False)
    if not isinstance(wait, bool):
        raise ValueError("`wait` must be a boolean.")
    wait_seconds = args.get("wait_seconds")
    if wait_seconds is not None and not isinstance(wait_seconds, (int, float)):
        raise ValueError("`wait_seconds` must be a number.")
    return wait, float(wait_seconds) if wait_seconds is not None else None


def handle_reviewer_start(args: dict[str, Any]) -> dict[str, Any]:
    cwd = args.get("cwd")
    tasks = args.get("tasks")
    if not isinstance(cwd, str) or not cwd.strip():
        raise ValueError("`cwd` is required and must be a non-empty directory path.")
    if not Path(cwd).is_dir():
        raise ValueError(f"`cwd` does not exist or is not a directory: {cwd}")
    if not isinstance(tasks, list) or not tasks:
        raise ValueError("`tasks` is required and must be a non-empty list.")

    wait, wait_seconds = _parse_wait_args(args)
    default_transcript = args.get("transcript_path")
    default_effort = args.get("effort")

    validated: list[tuple[int, str, tuple[list[str], str, str, str]]] = []
    for i, item in enumerate(tasks):
        if not isinstance(item, dict):
            raise ValueError(f"tasks[{i}] must be an object.")
        packet = item.get("packet")
        if not isinstance(packet, str) or not packet.strip():
            raise ValueError(f"tasks[{i}].packet is required and must be non-empty.")
        label = item.get("label")
        label_str = label.strip() if isinstance(label, str) and label.strip() else f"task-{i + 1}"
        sub_args: dict[str, Any] = {
            "cwd": cwd,
            "packet": packet,
            "mode": item.get("mode"),
            "effort": item.get("effort") or default_effort,
            "transcript_path": item.get("transcript_path") or default_transcript,
        }
        validated.append((i, label_str, _prepare_reviewer_start(sub_args)))

    def _run_batch(job: ReviewJob) -> dict[str, Any]:
        results: list[dict[str, Any] | None] = [None] * len(validated)

        def _run_one(idx: int, label_str: str, prep: tuple[list[str], str, str, str]) -> tuple[int, dict[str, Any]]:
            try:
                res = _exec_reviewer_start(*prep, job=job)
                return idx, {"label": label_str, **res}
            except Exception as exc:
                return idx, {"label": label_str, "error": str(exc)}

        with concurrent.futures.ThreadPoolExecutor(max_workers=len(validated)) as pool:
            futures = [pool.submit(_run_one, idx, label_str, prep) for idx, label_str, prep in validated]
            for fut in concurrent.futures.as_completed(futures):
                idx, out = fut.result()
                results[idx] = out

        return {"count": len(results), "results": results}

    return start_job(
        "reviewer_start",
        _run_batch,
        wait=wait,
        wait_seconds=wait_seconds,
        meta={"task_count": len(validated)},
    )


def handle_reviewer_resume(args: dict[str, Any]) -> dict[str, Any]:
    session_id = args.get("session_id")
    message = args.get("message")
    if not isinstance(session_id, str) or not session_id.strip():
        raise ValueError("`session_id` is required.")
    if not isinstance(message, str) or not message.strip():
        raise ValueError("`message` is required.")

    wait, wait_seconds = _parse_wait_args(args)
    effort = args.get("effort") or DEFAULT_EFFORT
    clean_session = session_id.strip()
    clean_message = message.strip()
    cmd = [
        CODEX_BIN,
        "exec",
        "resume",
        "-m",
        DEFAULT_MODEL,
        "-c",
        f'model_reasoning_effort="{effort}"',
        "--skip-git-repo-check",
        *ISOLATION_FLAGS,
        "--json",
        clean_session,
        "-",
    ]

    def _run(job: ReviewJob) -> dict[str, Any]:
        res = run_codex(cmd, clean_message, job=job)
        if not res.get("session_id"):
            res["session_id"] = clean_session
        res["model"] = DEFAULT_MODEL
        res["effort"] = effort
        return res

    return start_job("reviewer_resume", _run, wait=wait, wait_seconds=wait_seconds)


def handle_reviewer_wait(args: dict[str, Any]) -> dict[str, Any]:
    job_id = args.get("job_id")
    if not isinstance(job_id, str) or not job_id.strip():
        raise ValueError("`job_id` is required.")
    wait_seconds = args.get("wait_seconds")
    if wait_seconds is not None and not isinstance(wait_seconds, (int, float)):
        raise ValueError("`wait_seconds` must be a number.")
    return wait_job(job_id.strip(), wait_seconds)


def handle_reviewer_cancel(args: dict[str, Any]) -> dict[str, Any]:
    job_id = args.get("job_id")
    if not isinstance(job_id, str) or not job_id.strip():
        raise ValueError("`job_id` is required.")
    return cancel_job(job_id.strip())


TOOLS = [
    {
        "name": "reviewer_start",
        "description": (
            "Start one or more independent read-only Codex (gpt-6.2-sol) reviewer sessions in parallel. "
            "Async by default (wait=false): returns a job_id immediately "
            "for collection via reviewer_wait; pass wait=true to wait on the initial call. "
            "Supports design review, patch/code review, and stuck/open-ended triage. "
            "Returns per-task results with session_id for follow-up via reviewer_resume."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "cwd": {
                    "type": "string",
                    "description": "Absolute path to the repository or working directory to inspect (read-only).",
                },
                "tasks": {
                    "type": "array",
                    "minItems": 1,
                    "description": "One or more review slices to run concurrently (use a 1-item list for a single review).",
                    "items": {
                        "type": "object",
                        "properties": {
                            "label": {
                                "type": "string",
                                "description": "Short label for this slice (e.g. 'protocol', 'concurrency').",
                            },
                            "packet": {
                                "type": "string",
                                "description": (
                                    "Structured review packet: user intent & hard constraints, explicit non-goals, "
                                    "git diff or file:line scope, and verification output."
                                ),
                            },
                            "mode": {
                                "type": "string",
                                "enum": ["design", "review", "triage"],
                                "description": "Optional mode hint; inferred from packet if omitted.",
                            },
                            "effort": {
                                "type": "string",
                                "enum": ["low", "medium", "high", "xhigh", "max"],
                            },
                        },
                        "required": ["packet"],
                    },
                },
                "effort": {
                    "type": "string",
                    "enum": ["low", "medium", "high", "xhigh", "max"],
                    "description": "Default reasoning effort for all slices (defaults to medium).",
                },
                "transcript_path": {
                    "type": "string",
                    "description": (
                        "Optional path to the current Antigravity transcript.jsonl; recent user turns "
                        "will be extracted so the reviewer can verify raw user intent directly."
                    ),
                },
                "wait": {
                    "type": "boolean",
                    "description": "If false (default), return job_id immediately without blocking. If true, wait up to wait_seconds on this call.",
                },
                "wait_seconds": {
                    "type": "number",
                    "description": "Optional wait slice in seconds when wait=true (default 120, max 150).",
                },
            },
            "required": ["cwd", "tasks"],
        },
    },
    {
        "name": "reviewer_resume",
        "description": (
            "Resume an existing Codex (gpt-6.2-sol) reviewer session by session_id for follow-up "
            "review passes, verification of fixes, or next-unit deltas without losing context. "
            "Async by default (wait=false): returns a job_id immediately; pass wait=true to wait on the initial call."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "session_id": {
                    "type": "string",
                    "description": "The session_id returned by a previous reviewer_start call.",
                },
                "message": {
                    "type": "string",
                    "description": "Follow-up diff, test results, or questions for the reviewer.",
                },
                "effort": {
                    "type": "string",
                    "enum": ["low", "medium", "high", "xhigh", "max"],
                    "description": "Optional reasoning effort override (defaults to medium).",
                },
                "wait": {
                    "type": "boolean",
                    "description": "If false (default), return job_id immediately without blocking. If true, wait up to wait_seconds on this call.",
                },
                "wait_seconds": {
                    "type": "number",
                    "description": "Optional wait slice in seconds when wait=true (default 120, max 150).",
                },
            },
            "required": ["session_id", "message"],
        },
    },
    {
        "name": "reviewer_wait",
        "description": (
            "Wait for an async reviewer_start or reviewer_resume job by job_id. "
            "Repeat if it returns status='running' until it completes or codex exits with an error."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "string",
                    "description": "The job_id returned by reviewer_start or reviewer_resume.",
                },
                "wait_seconds": {
                    "type": "number",
                    "description": "Optional per-call wait slice in seconds (default 120, max 150; 0 for non-blocking poll).",
                },
            },
            "required": ["job_id"],
        },
    },
    {
        "name": "reviewer_cancel",
        "description": (
            "Cancel a running async reviewer_start or reviewer_resume job by job_id and terminate its codex process group(s)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "string",
                    "description": "The job_id returned by reviewer_start or reviewer_resume.",
                },
            },
            "required": ["job_id"],
        },
    },
]


def dispatch_tool_call(req_id: Any, params: dict[str, Any]) -> None:
    name = params.get("name")
    args = params.get("arguments") or {}
    try:
        if name == "reviewer_start":
            data = handle_reviewer_start(args)
        elif name == "reviewer_resume":
            data = handle_reviewer_resume(args)
        elif name == "reviewer_wait":
            data = handle_reviewer_wait(args)
        elif name == "reviewer_cancel":
            data = handle_reviewer_cancel(args)
        else:
            send_error(req_id, -32601, f"Unknown tool: {name}")
            return
        send_result(
            req_id,
            {
                "content": [
                    {
                        "type": "text",
                        "text": json.dumps(data, ensure_ascii=False, indent=2),
                    }
                ],
                "isError": False,
            },
        )
    except Exception as exc:
        send_result(
            req_id,
            {
                "content": [{"type": "text", "text": f"Error: {exc}"}],
                "isError": True,
            },
        )


def main() -> None:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue

        req_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}

        if method == "initialize":
            client_version = params.get("protocolVersion") or "2025-03-26"
            send_result(
                req_id,
                {
                    "protocolVersion": client_version,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "reviewer", "version": "1.0.0"},
                },
            )
        elif method == "notifications/initialized":
            continue
        elif method == "ping":
            send_result(req_id, {})
        elif method == "tools/list":
            send_result(req_id, {"tools": TOOLS})
        elif method == "tools/call":
            t = threading.Thread(target=dispatch_tool_call, args=(req_id, params), daemon=True)
            t.start()
        elif req_id is not None:
            send_error(req_id, -32601, f"Method not found: {method}")


if __name__ == "__main__":
    main()
