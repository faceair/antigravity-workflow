#!/usr/bin/env python3
"""Stop hook: continue when fullyIdle=true yet update_steps still has unfinished items."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

MAX_RETRIES = 2


def _parse_steps(raw_args: Any) -> list[dict[str, Any]] | None:
    if isinstance(raw_args, str):
        try:
            raw_args = json.loads(raw_args)
        except Exception:
            return None
    if not isinstance(raw_args, dict):
        return None
    steps = raw_args.get("steps")
    if isinstance(steps, str):
        try:
            steps = json.loads(steps)
        except Exception:
            return None
    if not isinstance(steps, list):
        return None
    return [s for s in steps if isinstance(s, dict)]


def _inspect_transcript(transcript_path: str) -> tuple[int, list[dict[str, Any]] | None]:
    path = Path(transcript_path)
    if not path.is_file():
        return -1, None

    rows_by_step: dict[int, dict[str, Any]] = {}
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
                step = obj.get("step_index")
                if isinstance(step, int):
                    rows_by_step[step] = obj
    except OSError:
        return -1, None

    last_user_step = -1
    for step, obj in rows_by_step.items():
        if obj.get("type") == "USER_INPUT" and step > last_user_step:
            last_user_step = step

    latest_steps: list[dict[str, Any]] | None = None
    for step in sorted(rows_by_step):
        if step <= last_user_step:
            continue
        obj = rows_by_step[step]
        if obj.get("type") != "PLANNER_RESPONSE":
            continue
        for tc in obj.get("tool_calls") or []:
            if not isinstance(tc, dict):
                continue
            if tc.get("name") == "update_steps":
                parsed = _parse_steps(tc.get("arguments") or tc.get("args"))
                if parsed is not None:
                    latest_steps = parsed

    return last_user_step, latest_steps


def _state_path() -> Path:
    default_dir = str(Path.home() / ".gemini" / "antigravity" / "plugin_data" / "workflow")
    data_dir = Path(os.environ.get("PLUGIN_DATA", default_dir)).expanduser()
    return data_dir / "stop_retries.json"


def _load_retries() -> dict[str, int]:
    p = _state_path()
    if not p.is_file():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_retries(data: dict[str, int]) -> None:
    p = _state_path()
    try:
        if len(data) > 200:
            for k in list(data.keys())[:-200]:
                data.pop(k, None)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except Exception:
        pass


def main() -> None:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        print("{}")
        return

    if payload.get("terminationReason") != "NO_TOOL_CALL":
        print("{}")
        return

    if payload.get("fullyIdle") is not True:
        print("{}")
        return

    transcript_path = payload.get("transcriptPath")
    if not isinstance(transcript_path, str) or not transcript_path.strip():
        print("{}")
        return

    last_user_step, latest_steps = _inspect_transcript(transcript_path.strip())
    if last_user_step < 0 or not latest_steps:
        print("{}")
        return

    unfinished = [s for s in latest_steps if s.get("status") in ("in_progress", "pending")]
    if not unfinished:
        print("{}")
        return

    conv_id = str(payload.get("conversationId") or "unknown")
    key = f"{conv_id}:{last_user_step}"
    retries = _load_retries()
    count = int(retries.get(key, 0))
    if count >= MAX_RETRIES:
        print("{}")
        return

    retries.pop(key, None)
    retries[key] = count + 1
    _save_retries(retries)

    formatted = ", ".join(f"[{s.get('status')}] {s.get('title', 'untitled')}" for s in unfinished)
    reason = (
        f"Unfinished steps remain while fully idle (no background tasks, subagents, or timers are active): "
        f"{formatted}. If you are waiting on remote work, call `schedule` now; if local work remains, "
        f"continue executing; if done or genuinely blocked, update `update_steps` accordingly and report clearly."
    )
    print(json.dumps({"decision": "continue", "reason": reason}, ensure_ascii=False))


if __name__ == "__main__":
    main()
