#!/usr/bin/env python3
"""PreInvocation hook: record user session once and inject project memory within token budget."""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import get_memory_root, is_user_session, record_session, resolve_project_dir

TOTAL_CHAR_BUDGET = 18000  # ~5,000 tokens
MEMORY_MD_FALLBACK_CAP = 8000
INJECTED_MARKER = "# Memory Guidance"


def _already_injected(memory_root: Path, conversation_id: str | None, transcript_path: str | None) -> bool:
    if conversation_id:
        state_file = memory_root / "state" / "injected_sessions.json"
        if state_file.is_file():
            try:
                data = json.loads(state_file.read_text(encoding="utf-8"))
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


def _mark_injected(memory_root: Path, conversation_id: str | None) -> None:
    if not conversation_id:
        return
    state_file = memory_root / "state" / "injected_sessions.json"
    try:
        data: list[str] = []
        if state_file.is_file():
            loaded = json.loads(state_file.read_text(encoding="utf-8"))
            if isinstance(loaded, list):
                data = [x for x in loaded if isinstance(x, str)]
        if conversation_id not in data:
            data.append(conversation_id)
        if len(data) > 500:
            data = data[-500:]
        state_file.parent.mkdir(parents=True, exist_ok=True)
        state_file.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except Exception:
        pass


def _read_nonempty(path: Path) -> str:
    if not path.is_file():
        return ""
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def _truncate_lines(text: str, budget: int, pointer_note: str) -> str:
    if len(text) <= budget:
        return text
    avail = max(0, budget - len(pointer_note) - 2)
    lines = text.splitlines()
    kept: list[str] = []
    used = 0
    for line in lines:
        add_len = len(line) + (1 if kept else 0)
        if used + add_len > avail:
            break
        kept.append(line)
        used += add_len
    if not kept:
        return text[:avail].rstrip() + "\n" + pointer_note
    return "\n".join(kept) + "\n" + pointer_note


def main() -> None:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        print("{}")
        return

    if payload.get("invocationNum", 0) != 0:
        print("{}")
        return

    memory_root = get_memory_root()
    workspace_paths = payload.get("workspacePaths") or []
    cwd = payload.get("cwd")
    conversation_id = payload.get("conversationId")
    transcript_path = payload.get("transcriptPath")

    if not is_user_session(transcript_path, payload.get("lastUserInput")):
        print("{}")
        return

    if _already_injected(memory_root, conversation_id, transcript_path):
        print("{}")
        return

    workspace, project_dir = resolve_project_dir(workspace_paths, cwd, memory_root)
    record_session(
        conversation_id,
        workspace,
        transcript_path,
        "PreInvocation",
        memory_root,
        project_name=project_dir.name if project_dir else None,
    )
    _mark_injected(memory_root, conversation_id)

    global_mem = _read_nonempty(memory_root / "global" / "MEMORY.md")

    summary_text = ""
    learned_text = ""
    memory_md_path: Path | None = None
    learned_path: Path | None = None

    if project_dir is not None and project_dir.is_dir():
        summary_path = project_dir / "memory_summary.md"
        mem_path = project_dir / "MEMORY.md"
        l_path = project_dir / "learned.md"

        if mem_path.is_file() and mem_path.stat().st_size > 0:
            memory_md_path = mem_path
        if l_path.is_file() and l_path.stat().st_size > 0:
            learned_path = l_path

        summary_text = _read_nonempty(summary_path)
        if not summary_text and memory_md_path is not None:
            raw_mem = _read_nonempty(memory_md_path)
            if raw_mem:
                summary_text = _truncate_lines(
                    raw_mem,
                    MEMORY_MD_FALLBACK_CAP,
                    f"... (truncated; read full MEMORY.md at {memory_md_path})",
                )
        learned_text = _read_nonempty(l_path)

    header_lines = [
        "# Memory Guidance",
        f"Project memory root: `{project_dir}`" if project_dir else f"Memory root: `{memory_root}`",
    ]
    if memory_md_path:
        header_lines.append(f"- Full `MEMORY.md`: `{memory_md_path}`")
    if learned_path:
        header_lines.append(f"- Full `learned.md`: `{learned_path}`")
    header_lines.extend([
        "Rules:",
        "- Memory is heuristic/process context; current repo files, runtime output, and user instructions win when they conflict.",
        "- Verify against current repository state before acting on memory.",
        "",
        "## Memory & Auto-Learn",
        "Use `memory_store` (`learn` / `manage_skill`) sparingly for durable, reusable signal:",
        "- **`learn`**: Save concise project lessons (conventions, environment quirks, resolved root causes, user preferences) to `learned.md`, or `scope: \"global\"` for machine-wide facts.",
        "- **`manage_skill`**: Create, update, list, or delete auto-managed procedural playbooks inside `~/.gemini/config/plugins/learned-skills/skills`; prefer updating an existing managed skill over creating a duplicate.",
    ])

    sections = ["\n".join(header_lines)]
    remaining = TOTAL_CHAR_BUDGET - len(sections[0])

    if summary_text and remaining > 200:
        block = f"## Memory Summary\n{summary_text}"
        if len(block) > remaining:
            block = _truncate_lines(
                block,
                remaining,
                f"... (truncated; read full memory at {memory_md_path or project_dir})",
            )
        sections.append(block)
        remaining -= len(block) + 2

    if global_mem and remaining > 200:
        block = f"## Global Memory\n{global_mem}"
        if len(block) > remaining:
            block = _truncate_lines(
                block,
                remaining,
                f"... (truncated; read full global memory at {memory_root / 'global' / 'MEMORY.md'})",
            )
        sections.append(block)
        remaining -= len(block) + 2

    if learned_text and remaining > 200:
        pointer = f"... (truncated; search full learned notes on demand with rg at {learned_path})"
        prefix = "## Learned Lessons (newest-first; verify against repo before relying)\n"
        if len(prefix) + len(learned_text) <= remaining:
            sections.append(prefix + learned_text)
        else:
            body_budget = max(0, remaining - len(prefix))
            clipped = _truncate_lines(learned_text, body_budget, pointer)
            sections.append(prefix + clipped)

    output = {
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": "\n\n".join(sections),
                }
            }
        ]
    }
    print(json.dumps(output, ensure_ascii=False))


if __name__ == "__main__":
    main()
