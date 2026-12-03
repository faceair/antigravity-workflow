"""Shared helpers for memory hooks and MCP store server."""

from __future__ import annotations

import hashlib
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path


def get_memory_root() -> Path:
    return Path(os.environ.get("MEMORY_ROOT", str(Path.home() / ".gemini" / "memory"))).expanduser()


def _is_parent_agent_message(obj: dict) -> bool:
    if obj.get("type") != "SYSTEM_MESSAGE":
        return False
    content = str(obj.get("content") or "")
    body = content.split("<SYSTEM_MESSAGE>\n", 1)[-1]
    return body.startswith("[Message]") and "sender=" in body[:160]


def is_user_session(transcript_path: str | None, last_user_input: str | None = None) -> bool:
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


def _find_git_root(path: Path) -> Path | None:
    cur = path if path.is_dir() else path.parent
    while True:
        if (cur / ".git").exists():
            return cur
        if cur.parent == cur:
            return None
        cur = cur.parent


def _derive_short_name(canonical: str, projects_dir: Path) -> str:
    base = re.sub(r"[^A-Za-z0-9._-]+", "-", Path(canonical).name).strip("-") or "root"
    cand = projects_dir / base
    if not cand.exists():
        return base
    meta_file = cand / "meta.json"
    if meta_file.is_file():
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            if meta.get("workspace") == canonical:
                return base
        except Exception:
            pass
    digest = hashlib.sha1(canonical.encode("utf-8")).hexdigest()[:4]
    return f"{base}-{digest}"


def resolve_project_dir(
    workspace_paths: list[str] | None,
    cwd: str | None,
    memory_root: Path | None = None,
) -> tuple[str | None, Path | None]:
    """Resolve canonical workspace path and its clean short-name project memory directory."""
    root = memory_root or get_memory_root()
    projects_dir = root / "projects"

    candidates = [p for p in (workspace_paths or []) if isinstance(p, str) and p.strip()]
    if isinstance(cwd, str) and cwd.strip():
        candidates.append(cwd.strip())
    if not candidates:
        return None, None

    raw_path = Path(candidates[0]).expanduser()
    try:
        resolved = raw_path.resolve()
    except OSError:
        resolved = raw_path

    git_root = _find_git_root(resolved)
    canonical = str(git_root if git_root is not None else resolved)

    # Scan existing projects/<name>/meta.json for exact or ancestor workspace match
    if projects_dir.is_dir():
        meta_map: dict[str, Path] = {}
        for d in projects_dir.iterdir():
            if not d.is_dir():
                continue
            mf = d / "meta.json"
            if mf.is_file():
                try:
                    ws = json.loads(mf.read_text(encoding="utf-8")).get("workspace")
                    if isinstance(ws, str) and ws:
                        meta_map[ws] = d
                except Exception:
                    pass
        cur = resolved
        stop_at = git_root if git_root is not None else resolved
        while True:
            if str(cur) in meta_map:
                return str(cur), meta_map[str(cur)]
            if cur == stop_at or cur.parent == cur:
                break
            cur = cur.parent

    name = _derive_short_name(canonical, projects_dir)
    return canonical, projects_dir / name


def record_session(
    conversation_id: str | None,
    workspace: str | None,
    transcript_path: str | None,
    event_name: str,
    memory_root: Path | None = None,
    project_name: str | None = None,
) -> None:
    """Append a session event to state/sessions.jsonl; fail silently on I/O errors."""
    if not conversation_id or not transcript_path:
        return
    root = memory_root or get_memory_root()
    state_dir = root / "state"
    entry = {
        "conversationId": conversation_id,
        "workspace": workspace,
        "project": project_name,
        "transcriptPath": transcript_path,
        "event": event_name,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    try:
        state_dir.mkdir(parents=True, exist_ok=True)
        with (state_dir / "sessions.jsonl").open("a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except OSError:
        pass
