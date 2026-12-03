#!/usr/bin/env python3
"""PreInvocation hook: inject Engineering Workflow rules once on top-level user sessions only."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

INJECTED_MARKER = "# Engineering Workflow"
RULES_PATH = Path(__file__).resolve().parent.parent / "prompts" / "workflow_rules.md"


def _state_path() -> Path:
    default_dir = str(Path.home() / ".gemini" / "antigravity" / "plugin_data" / "workflow")
    data_dir = Path(os.environ.get("PLUGIN_DATA", default_dir)).expanduser()
    return data_dir / "injected_sessions.json"


def _is_parent_agent_message(obj: dict) -> bool:
    if obj.get("type") != "SYSTEM_MESSAGE":
        return False
    content = str(obj.get("content") or "")
    body = content.split("<SYSTEM_MESSAGE>\n", 1)[-1]
    return body.startswith("[Message]") and "sender=" in body[:160]


def _is_user_session(transcript_path: str | None, last_user_input: str | None = None) -> bool:
    """Return True for top-level user sessions; False for subagents started by a parent message."""
    if isinstance(transcript_path, str) and transcript_path.strip():
        p = Path(transcript_path.strip())
        if p.is_file() and p.stat().st_size > 0:
            try:
                with p.open("r", encoding="utf-8", errors="replace") as f:
                    for line in f:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            obj = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(obj, dict):
                            continue
                        if _is_parent_agent_message(obj):
                            return False
                        if obj.get("type") == "USER_INPUT":
                            return True
                return False
            except OSError:
                pass
    return bool(isinstance(last_user_input, str) and last_user_input.strip())


def _already_injected(conversation_id: str | None, transcript_path: str | None) -> bool:
    if conversation_id:
        sf = _state_path()
        if sf.is_file():
            try:
                data = json.loads(sf.read_text(encoding="utf-8"))
                if isinstance(data, list) and conversation_id in data:
                    return True
            except Exception:
                pass
    if isinstance(transcript_path, str) and transcript_path.strip():
        p = Path(transcript_path.strip())
        if p.is_file():
            try:
                if INJECTED_MARKER in p.read_text(encoding="utf-8", errors="replace"):
                    return True
            except OSError:
                pass
    return False


def _mark_injected(conversation_id: str | None) -> None:
    if not conversation_id:
        return
    sf = _state_path()
    try:
        data: list[str] = []
        if sf.is_file():
            loaded = json.loads(sf.read_text(encoding="utf-8"))
            if isinstance(loaded, list):
                data = [x for x in loaded if isinstance(x, str)]
        if conversation_id not in data:
            data.append(conversation_id)
        if len(data) > 500:
            data = data[-500:]
        sf.parent.mkdir(parents=True, exist_ok=True)
        sf.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except Exception:
        pass


def main() -> None:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        print("{}")
        return

    if payload.get("invocationNum", 0) != 0:
        print("{}")
        return

    conversation_id = payload.get("conversationId")
    transcript_path = payload.get("transcriptPath")

    if not _is_user_session(transcript_path, payload.get("lastUserInput")):
        print("{}")
        return

    if _already_injected(conversation_id, transcript_path):
        print("{}")
        return

    if not RULES_PATH.is_file():
        print("{}")
        return

    try:
        rules_text = RULES_PATH.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        print("{}")
        return

    if not rules_text:
        print("{}")
        return

    _mark_injected(conversation_id)
    output = {
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": rules_text,
                }
            }
        ]
    }
    print(json.dumps(output, ensure_ascii=False))


if __name__ == "__main__":
    main()
