#!/usr/bin/env python3
"""Zero-dependency stdio MCP server exposing a read-only Codex reviewer."""

from __future__ import annotations

import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any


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


CODEX_BIN = _resolve_codex_bin()
DEFAULT_MODEL = os.environ.get("REVIEWER_MODEL", "gpt-6.2-sol")
DEFAULT_EFFORT = os.environ.get("REVIEWER_EFFORT", "medium")
DEFAULT_TIMEOUT = int(os.environ.get("REVIEWER_TIMEOUT_SECONDS", "600"))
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


def run_codex(cmd: list[str], prompt: str, cwd: str | None = None) -> dict[str, Any]:
    with tempfile.NamedTemporaryFile(prefix="codex-reviewer-", suffix=".md", delete=False) as tf:
        out_path = tf.name
    try:
        json_idx = cmd.index("--json") + 1
        full_cmd = cmd[:json_idx] + ["-o", out_path] + cmd[json_idx:]
        proc = subprocess.run(
            full_cmd,
            input=prompt,
            text=True,
            capture_output=True,
            cwd=cwd,
            timeout=DEFAULT_TIMEOUT,
            check=False,
        )
        session_id, fallback_reply = parse_codex_jsonl(proc.stdout)
        reply = ""
        try:
            reply = Path(out_path).read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            pass
        if not reply:
            reply = fallback_reply.strip()

        if proc.returncode != 0 and not reply:
            err_detail = (proc.stderr or proc.stdout).strip()[-2000:]
            raise RuntimeError(f"codex exited with code {proc.returncode}: {err_detail}")

        result: dict[str, Any] = {
            "session_id": session_id,
            "reply": reply,
        }
        if proc.returncode != 0:
            result["warning"] = f"codex exited with code {proc.returncode}"
        return result
    finally:
        try:
            os.unlink(out_path)
        except OSError:
            pass


def handle_reviewer_start(args: dict[str, Any]) -> dict[str, Any]:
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
    res = run_codex(cmd, full_prompt, cwd=cwd)
    res["model"] = DEFAULT_MODEL
    res["effort"] = effort
    return res


def handle_reviewer_resume(args: dict[str, Any]) -> dict[str, Any]:
    session_id = args.get("session_id")
    message = args.get("message")
    if not isinstance(session_id, str) or not session_id.strip():
        raise ValueError("`session_id` is required.")
    if not isinstance(message, str) or not message.strip():
        raise ValueError("`message` is required.")

    effort = args.get("effort") or DEFAULT_EFFORT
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
        session_id.strip(),
        "-",
    ]
    res = run_codex(cmd, message.strip())
    if not res.get("session_id"):
        res["session_id"] = session_id.strip()
    res["model"] = DEFAULT_MODEL
    res["effort"] = effort
    return res


def handle_reviewer_start_batch(args: dict[str, Any]) -> dict[str, Any]:
    cwd = args.get("cwd")
    tasks = args.get("tasks")
    if not isinstance(cwd, str) or not cwd.strip():
        raise ValueError("`cwd` is required and must be a non-empty directory path.")
    if not Path(cwd).is_dir():
        raise ValueError(f"`cwd` does not exist or is not a directory: {cwd}")
    if not isinstance(tasks, list) or not tasks:
        raise ValueError("`tasks` is required and must be a non-empty list.")

    default_transcript = args.get("transcript_path")
    default_effort = args.get("effort")

    validated: list[tuple[int, str, dict[str, Any]]] = []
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
        validated.append((i, label_str, sub_args))

    results: list[dict[str, Any] | None] = [None] * len(validated)

    def _run_one(idx: int, label_str: str, sub_args: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        try:
            res = handle_reviewer_start(sub_args)
            return idx, {"label": label_str, **res}
        except Exception as exc:
            return idx, {"label": label_str, "error": str(exc)}

    max_workers = min(len(validated), 6)
    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
        futures = [pool.submit(_run_one, idx, label_str, sub_args) for idx, label_str, sub_args in validated]
        for fut in concurrent.futures.as_completed(futures):
            idx, out = fut.result()
            results[idx] = out

    return {"count": len(results), "results": results}


TOOLS = [
    {
        "name": "reviewer_start",
        "description": (
            "Start a new independent read-only Codex (gpt-6.2-sol) technical reviewer session. "
            "Supports design review, patch/code review, and stuck/open-ended triage. "
            "Can be invoked in parallel across subsystems or risk dimensions. "
            "Returns a session_id for follow-up calls via reviewer_resume."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "cwd": {
                    "type": "string",
                    "description": "Absolute path to the repository or working directory to inspect (read-only).",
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
                    "description": "Reasoning effort override (defaults to medium).",
                },
                "transcript_path": {
                    "type": "string",
                    "description": (
                        "Optional path to the current Antigravity transcript.jsonl; recent user turns "
                        "will be extracted so the reviewer can verify raw user intent directly."
                    ),
                },
            },
            "required": ["cwd", "packet"],
        },
    },
    {
        "name": "reviewer_start_batch",
        "description": (
            "Start multiple independent read-only Codex (gpt-6.2-sol) reviewer sessions in parallel "
            "in a single call. Use this whenever a review spans multiple subsystems or risk dimensions. "
            "Returns per-task results with session_id for optional follow-up via reviewer_resume."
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
                    "description": "List of parallel review slices to run concurrently.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "label": {
                                "type": "string",
                                "description": "Short label for this slice (e.g. 'protocol', 'concurrency').",
                            },
                            "packet": {
                                "type": "string",
                                "description": "Structured review packet for this slice.",
                            },
                            "mode": {
                                "type": "string",
                                "enum": ["design", "review", "triage"],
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
                    "description": "Optional path to the current Antigravity transcript.jsonl.",
                },
            },
            "required": ["cwd", "tasks"],
        },
    },
    {
        "name": "reviewer_resume",
        "description": (
            "Resume an existing Codex (gpt-6.2-sol) reviewer session by session_id for follow-up "
            "review passes, verification of fixes, or next-unit deltas without losing context."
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
            },
            "required": ["session_id", "message"],
        },
    },
]


def dispatch_tool_call(req_id: Any, params: dict[str, Any]) -> None:
    name = params.get("name")
    args = params.get("arguments") or {}
    try:
        if name == "reviewer_start":
            data = handle_reviewer_start(args)
        elif name == "reviewer_start_batch":
            data = handle_reviewer_start_batch(args)
        elif name == "reviewer_resume":
            data = handle_reviewer_resume(args)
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
