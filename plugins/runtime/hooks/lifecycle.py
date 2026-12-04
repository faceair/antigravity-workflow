#!/usr/bin/env python3
"""Lifecycle hooks for omp-runtime: host-bound session routing and multi-instance turn lifecycle."""

from __future__ import annotations

import errno
import json
import os
import re
import socket
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

TARGET_SERVERS = {"runtime_eval", "runtime", "eval", "omp-runtime_host", "omp-runtime", "omp_runtime", "host"}
TARGET_TOOLS = {"eval", "runtime_status"}


def _state_dir() -> Path:
    raw = os.environ.get("OMP_RUNTIME_STATE_DIR", "").strip()
    if raw:
        return Path(raw).expanduser()
    return Path.home() / ".gemini" / "omp-runtime"


def _safe_session_key(conv_id: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]", "_", conv_id)[:120]
    return cleaned or "default"


def _read_prev_snapshot(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        return loaded if isinstance(loaded, dict) else {}
    except Exception:
        return {}


def _atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(path.parent, 0o700)
        fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=str(path.parent))
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
                f.write("\n")
            os.replace(tmp_name, path)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
    except Exception:
        pass


def _latest_user_step_index(transcript_path: Any) -> int | None:
    """Return a monotonic integer marker for the latest explicit USER_INPUT step, or None if unavailable."""
    if not isinstance(transcript_path, str) or not transcript_path.strip():
        return None
    p = Path(transcript_path.strip())
    if not p.is_file():
        return None
    try:
        latest: int | None = None
        with p.open("r", encoding="utf-8", errors="replace") as f:
            for line in f:
                raw = line.strip()
                if not raw:
                    continue
                try:
                    obj = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                if not isinstance(obj, dict):
                    continue
                if obj.get("type") == "USER_INPUT" and obj.get("source") in (None, "USER_EXPLICIT"):
                    step_idx = obj.get("step_index")
                    if isinstance(step_idx, int) and not isinstance(step_idx, bool):
                        if latest is None or step_idx > latest:
                            latest = step_idx
        return latest
    except OSError:
        return None


def _resolve_cwd_and_model(payload: dict[str, Any]) -> tuple[str, str]:
    cwd = str(payload.get("cwd") or "").strip()
    if not cwd:
        workspaces = payload.get("workspacePaths")
        if isinstance(workspaces, list) and workspaces and isinstance(workspaces[0], str):
            cwd = workspaces[0]
    model_name = str(payload.get("modelName") or "auto").strip() or "auto"
    return cwd, model_name


def _broadcast_control_message(message: dict[str, Any]) -> None:
    sockets_dir = _state_dir() / "sockets"
    if not sockets_dir.is_dir():
        return
    raw = (json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8")
    for sock_path in list(sockets_dir.glob("mcp-*.sock")):
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                s.settimeout(0.25)
                s.connect(str(sock_path))
                s.sendall(raw)
        except OSError as exc:
            if exc.errno in (errno.ECONNREFUSED, errno.ENOENT):
                try:
                    sock_path.unlink()
                except OSError:
                    pass
        except Exception:
            pass


def _build_session_overwrite(tool_call: dict[str, Any], conv_id: str) -> dict[str, Any] | None:
    if not conv_id:
        return None
    name = str(tool_call.get("name") or "")
    args = tool_call.get("args")
    if not isinstance(args, dict):
        return None

    if name in ("call_mcp_tool", "generic"):
        server = str(args.get("ServerName") or args.get("serverName") or "")
        tool_name = str(args.get("ToolName") or args.get("toolName") or "")
        if server not in TARGET_SERVERS or tool_name not in TARGET_TOOLS:
            return None
        arg_key = "Arguments" if "Arguments" in args else ("arguments" if "arguments" in args else "Arguments")
        raw_inner = args.get(arg_key)
        was_string = isinstance(raw_inner, str)
        if was_string:
            try:
                inner = json.loads(raw_inner) if raw_inner.strip() else {}
            except Exception:
                return None
        elif isinstance(raw_inner, dict):
            inner = dict(raw_inner)
        elif raw_inner is None:
            inner = {}
        else:
            return None

        if not isinstance(inner, dict):
            return None
        if inner.get("session_id") == conv_id:
            return None
        inner["session_id"] = conv_id
        return {arg_key: json.dumps(inner, ensure_ascii=False) if was_string else inner}

    if name in (
        "runtime_eval_eval",
        "runtime_eval_runtime_status",
        "omp-runtime_host_eval",
        "omp_runtime_eval",
        "omp-runtime_host_runtime_status",
    ):
        if args.get("session_id") == conv_id:
            return None
        return {"session_id": conv_id}

    return None


def main() -> None:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        print("{}")
        return

    if not isinstance(payload, dict):
        print("{}")
        return

    event = str(payload.get("hookEventName") or "")
    conv_id = str(payload.get("conversationId") or "").strip() or "default"
    snap_path = _state_dir() / "sessions" / f"{_safe_session_key(conv_id)}.json"
    prev = _read_prev_snapshot(snap_path)
    cwd, model_name = _resolve_cwd_and_model(payload)
    raw_prev_step = prev.get("lastUserStepIndex")
    prev_step = raw_prev_step if isinstance(raw_prev_step, int) and not isinstance(raw_prev_step, bool) else None

    if event == "PreInvocation":
        prev_in_flight = bool(prev.get("turnInFlight"))
        current_step = _latest_user_step_index(payload.get("transcriptPath"))

        # Fail-closed: only clear a physical Esc lock when the host transcript proves a strictly
        # newer explicit USER_INPUT step arrived since the last recorded user step.
        acknowledge_escape = bool(
            current_step is not None and prev_step is not None and current_step > prev_step
        )
        next_step = current_step if current_step is not None else prev_step
        begin_turn = not prev_in_flight

        snap = {
            "sessionId": conv_id,
            "cwd": cwd or str(prev.get("cwd") or ""),
            "modelName": model_name,
            "turnInFlight": True,
            "lastUserStepIndex": next_step,
            "updatedAt": time.time(),
        }
        _atomic_write_json(snap_path, snap)
        _broadcast_control_message(
            {
                "op": "turn_start",
                "sessionId": conv_id,
                "cwd": snap["cwd"],
                "modelName": snap["modelName"],
                "acknowledgeEscape": acknowledge_escape,
                "beginTurn": begin_turn,
            }
        )
        print("{}")
        return

    if event == "PreToolUse":
        current_step = _latest_user_step_index(payload.get("transcriptPath"))
        snap = {
            "sessionId": conv_id,
            "cwd": cwd or str(prev.get("cwd") or ""),
            "modelName": model_name,
            "turnInFlight": True,
            "lastUserStepIndex": current_step if current_step is not None else prev_step,
            "updatedAt": time.time(),
        }
        _atomic_write_json(snap_path, snap)
        tool_call = payload.get("toolCall")
        overwrite = _build_session_overwrite(tool_call, conv_id) if isinstance(tool_call, dict) else None
        out: dict[str, Any] = {"decision": "allow"}
        if overwrite:
            out["overwrite"] = overwrite
        print(json.dumps(out, ensure_ascii=False))
        return

    if event == "Stop":
        fully_idle = payload.get("fullyIdle") is True
        reason = str(payload.get("terminationReason") or "")
        if fully_idle or reason in ("USER_CANCELED", "ERROR"):
            snap = {
                "sessionId": conv_id,
                "cwd": cwd or str(prev.get("cwd") or ""),
                "modelName": model_name,
                "turnInFlight": False,
                "lastUserStepIndex": prev_step,
                "updatedAt": time.time(),
            }
            _atomic_write_json(snap_path, snap)
            _broadcast_control_message(
                {
                    "op": "turn_end",
                    "sessionId": conv_id,
                    "reason": reason,
                }
            )
        print("{}")
        return

    print("{}")


if __name__ == "__main__":
    main()
