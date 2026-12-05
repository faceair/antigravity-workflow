#!/usr/bin/env python3
"""Zero-dependency stdio MCP server exposing `learn` and `manage_skill` with OMP-grade guardrails."""

from __future__ import annotations

import json
import os
import re
import shutil
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

HOOKS_DIR = Path(__file__).resolve().parent.parent / "hooks"
sys.path.insert(0, str(HOOKS_DIR))
from common import get_memory_root, resolve_project_dir  # noqa: E402

GLOBAL_SKILLS_DIR = Path(
    os.environ.get(
        "GLOBAL_SKILLS_DIR",
        str(Path.home() / ".agents" / "skills"),
    )
).expanduser()
GEMINI_CONFIG_DIR = Path(os.environ.get("GEMINI_CONFIG_DIR", str(Path.home() / ".gemini" / "config"))).expanduser()

MAX_MEMORY_CHARS = 2000
MAX_CONTEXT_CHARS = 400
MAX_LEARNED_BULLETS = 100
MAX_SKILL_BYTES = 64000
SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
MANAGED_BY = "oh-my-antigravity"
MANAGED_BY_RE = re.compile(r"^\s*managed-by:\s*['\"]?oh-my-antigravity['\"]?\s*$", re.MULTILINE)

SECRET_PATTERNS = [
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bBearer\s+[A-Za-z0-9._-]{16,}\b", re.IGNORECASE),
]

WRITE_LOCK = threading.Lock()
FILE_LOCK = threading.Lock()


def send_json(payload: dict[str, Any]) -> None:
    line = json.dumps(payload, ensure_ascii=False)
    with WRITE_LOCK:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def send_result(req_id: Any, result: dict[str, Any]) -> None:
    send_json({"jsonrpc": "2.0", "id": req_id, "result": result})


def send_error(req_id: Any, code: int, message: str) -> None:
    send_json({"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}})


def redact_secrets(text: str) -> str:
    out = text
    for pat in SECRET_PATTERNS:
        if "Bearer" in pat.pattern:
            out = pat.sub("Bearer [REDACTED]", out)
        else:
            out = pat.sub("[REDACTED]", out)
    return out


def sanitize_single_line(text: str, max_chars: int) -> str:
    cleaned = redact_secrets(text)
    cleaned = re.sub(r"[\r\n\t]+", " ", cleaned)
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    if len(cleaned) > max_chars:
        cleaned = cleaned[:max_chars].rstrip()
    return cleaned


def atomic_write(target: Path, content: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def handle_learn(args: dict[str, Any]) -> dict[str, Any]:
    cwd = args.get("cwd")
    raw_memory = args.get("memory")
    raw_context = args.get("context") or ""
    scope = (args.get("scope") or "project").strip().lower()

    if not isinstance(raw_memory, str) or not raw_memory.strip():
        raise ValueError("`memory` is required and must be a non-empty string.")
    if scope not in ("project", "global"):
        raise ValueError("`scope` must be 'project' or 'global'.")

    memory_text = sanitize_single_line(raw_memory, MAX_MEMORY_CHARS)
    if not memory_text:
        raise ValueError("Lesson was empty after sanitization; nothing stored.")

    context_text = sanitize_single_line(str(raw_context), MAX_CONTEXT_CHARS) if raw_context else ""
    bullet = f"- {memory_text}"
    if context_text:
        bullet += f" _(context: {context_text})_"

    memory_root = get_memory_root()

    if scope == "global":
        target = memory_root / "global" / "MEMORY.md"
    else:
        if not isinstance(cwd, str) or not cwd.strip():
            raise ValueError("`cwd` is required when scope is 'project'.")
        workspace, project_dir = resolve_project_dir([], cwd, memory_root)
        if project_dir is None:
            raise ValueError(f"Could not resolve project memory directory for cwd: {cwd}")
        project_dir.mkdir(parents=True, exist_ok=True)
        meta_path = project_dir / "meta.json"
        if not meta_path.exists():
            meta = {"name": project_dir.name, "workspace": workspace or cwd}
            atomic_write(meta_path, json.dumps(meta, indent=2) + "\n")
        target = project_dir / "learned.md"

    normalized_new = re.sub(r"\s+", " ", bullet).strip().lower()

    with FILE_LOCK:
        existing_lines: list[str] = []
        if target.is_file():
            existing_lines = target.read_text(encoding="utf-8", errors="replace").splitlines()

        non_bullets: list[str] = []
        bullets: list[str] = []
        for line in existing_lines:
            if line.lstrip().startswith("- "):
                norm = re.sub(r"\s+", " ", line).strip().lower()
                if norm != normalized_new:
                    bullets.append(line)
            else:
                non_bullets.append(line)

        new_bullets = [bullet] + bullets[: MAX_LEARNED_BULLETS - 1]
        # Preserve any leading prose/headers, then newest-first bullets.
        while non_bullets and not non_bullets[-1].strip():
            non_bullets.pop()
        if non_bullets:
            rendered = "\n".join(non_bullets) + "\n\n" + "\n".join(new_bullets) + "\n"
        else:
            rendered = "\n".join(new_bullets) + "\n"
        atomic_write(target, rendered)

    return {"stored": True, "scope": scope, "path": str(target), "entry": bullet}


def _find_authored_skill_conflict(name: str) -> Path | None:
    standalone = GEMINI_CONFIG_DIR / "skills" / name / "SKILL.md"
    if standalone.is_file():
        return standalone
    plugins_dir = GEMINI_CONFIG_DIR / "plugins"
    if plugins_dir.is_dir():
        for plugin in plugins_dir.iterdir():
            if not plugin.is_dir():
                continue
            cand = plugin / "skills" / name / "SKILL.md"
            if cand.is_file():
                return cand
    return None


def _sanitize_description(desc: str) -> str:
    cleaned = redact_secrets(desc)
    cleaned = re.sub(r"[\x00-\x1f\x7f<>`]", " ", cleaned)
    cleaned = re.sub(r"~{2,}", "~", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _strip_frontmatter(body: str) -> str:
    stripped = body.lstrip()
    if stripped.startswith("---\n"):
        end = stripped.find("\n---\n", 4)
        if end != -1:
            return stripped[end + 5 :].lstrip()
    return body.strip()


def _extract_frontmatter(text: str) -> str:
    stripped = text.lstrip()
    if not stripped.startswith("---\n"):
        return ""
    end = stripped.find("\n---\n", 4)
    if end == -1:
        return ""
    return stripped[4:end]


def _is_managed_skill(skill_file: Path) -> bool:
    if not skill_file.is_file():
        return False
    try:
        fm = _extract_frontmatter(skill_file.read_text(encoding="utf-8", errors="replace"))
    except OSError:
        return False
    return bool(MANAGED_BY_RE.search(fm))


def _resolve_skills_root(scope: str, cwd: Any) -> Path:
    if scope == "global":
        return GLOBAL_SKILLS_DIR.resolve()
    if not isinstance(cwd, str) or not cwd.strip():
        raise ValueError("`cwd` is required when scope is 'project'.")
    raw = Path(cwd.strip()).expanduser()
    try:
        resolved = raw.resolve()
    except OSError as exc:
        raise ValueError(f"Invalid `cwd`: {cwd}") from exc
    if not resolved.is_dir():
        raise ValueError(f"`cwd` directory does not exist: {cwd}")
    workspace, _ = resolve_project_dir([], str(resolved), get_memory_root())
    if not workspace:
        raise ValueError(f"Could not resolve project workspace for cwd: {cwd}")
    ws_path = Path(workspace).resolve()
    if ws_path == ws_path.parent:
        raise ValueError(
            "Cannot manage project-scoped skills at filesystem root '/'; "
            "pass a project workspace `cwd` or use scope='global'."
        )
    return (ws_path / ".agents" / "skills").resolve()


def handle_manage_skill(args: dict[str, Any]) -> dict[str, Any]:
    action = (args.get("action") or "").strip().lower()
    if action not in ("create", "update", "delete", "list"):
        raise ValueError("`action` must be one of: create, update, delete, list.")

    scope = (args.get("scope") or "project").strip().lower()
    if scope not in ("project", "global"):
        raise ValueError("`scope` must be 'project' or 'global'.")

    skills_root = _resolve_skills_root(scope, args.get("cwd"))

    if action == "list":
        items = []
        if skills_root.is_dir():
            for d in sorted(skills_root.iterdir()):
                skill_md = d / "SKILL.md"
                if not (d.is_dir() and skill_md.is_file()):
                    continue
                txt = skill_md.read_text(encoding="utf-8", errors="replace")
                m = re.search(r"^description:\s*(.+)$", txt, re.MULTILINE)
                items.append({
                    "name": d.name,
                    "description": m.group(1).strip() if m else "",
                    "managed": bool(MANAGED_BY_RE.search(_extract_frontmatter(txt))),
                    "path": str(skill_md),
                })
        return {"skills": items, "count": len(items), "scope": scope, "root": str(skills_root)}

    raw_name = args.get("name")
    if not isinstance(raw_name, str) or not raw_name.strip():
        raise ValueError("`name` is required.")
    name = raw_name.strip().lower()
    if not SKILL_NAME_RE.match(name):
        raise ValueError("`name` must match ^[a-z0-9][a-z0-9-]{0,63}$.")

    target_dir = (skills_root / name).resolve()
    if target_dir.parent != skills_root:
        raise ValueError("Invalid skill path traversal.")
    skill_file = target_dir / "SKILL.md"

    if action == "delete":
        if not target_dir.exists():
            return {"deleted": False, "name": name, "scope": scope, "reason": "not found"}
        if skill_file.exists() and not _is_managed_skill(skill_file):
            raise ValueError(
                f"Skill '{name}' in {scope} scope is not managed by {MANAGED_BY}; refusing to delete."
            )
        shutil.rmtree(target_dir)
        return {"deleted": True, "name": name, "scope": scope}

    raw_desc = args.get("description")
    raw_body = args.get("body")
    if not isinstance(raw_desc, str) or not raw_desc.strip():
        raise ValueError("`description` is required for create/update.")
    if not isinstance(raw_body, str) or not raw_body.strip():
        raise ValueError("`body` is required for create/update.")

    desc = _sanitize_description(raw_desc)
    if not desc:
        raise ValueError("`description` was empty after sanitization.")
    body = redact_secrets(_strip_frontmatter(raw_body))
    if not body:
        raise ValueError("`body` was empty after sanitization.")

    if action == "create":
        if scope == "global":
            conflict = _find_authored_skill_conflict(name)
            if conflict:
                raise ValueError(f"Name '{name}' conflicts with existing authored skill at {conflict}.")
        if skill_file.exists():
            raise ValueError(f"Skill '{name}' already exists in {scope} scope; use action='update'.")
    elif action == "update":
        if not skill_file.exists():
            raise ValueError(f"Skill '{name}' does not exist in {scope} scope; use action='create'.")
        if not _is_managed_skill(skill_file):
            raise ValueError(
                f"Skill '{name}' in {scope} scope is not managed by {MANAGED_BY}; refusing to overwrite."
            )

    escaped_desc = desc.replace('"', '\\"')
    rendered = (
        f'---\nname: {name}\ndescription: "{escaped_desc}"\n'
        f"metadata:\n  managed-by: {MANAGED_BY}\n---\n\n{body}\n"
    )
    if len(rendered.encode("utf-8")) > MAX_SKILL_BYTES:
        raise ValueError(f"Rendered SKILL.md exceeds {MAX_SKILL_BYTES} UTF-8 bytes.")

    with FILE_LOCK:
        atomic_write(skill_file, rendered)

    return {"action": action, "name": name, "scope": scope, "path": str(skill_file)}


TOOLS = [
    {
        "name": "learn",
        "description": (
            "Capture a durable, self-contained lesson into project-scoped learned.md (or global MEMORY.md). "
            "Newest-first, deduplicated, secret-redacted, capped at 100 entries. Use sparingly for concrete "
            "facts, constraints, pitfalls, or user preferences."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "cwd": {
                    "type": "string",
                    "description": "Workspace or current working directory path (required for scope='project').",
                },
                "memory": {
                    "type": "string",
                    "description": "Durable, self-contained lesson to remember: what, when, and why (<= 2000 chars).",
                },
                "context": {
                    "type": "string",
                    "description": "Optional short source context (<= 400 chars).",
                },
                "scope": {
                    "type": "string",
                    "enum": ["project", "global"],
                    "description": "Target scope: 'project' (default) or 'global'.",
                },
            },
            "required": ["memory"],
        },
    },
    {
        "name": "manage_skill",
        "description": (
            "Create, update, delete, or list procedural skills. Defaults to scope='project' "
            "(writes to `<workspace>/.agents/skills/<name>/SKILL.md` for repo/directory-specific playbooks); "
            "use scope='global' (writes to `~/.agents/skills/<name>/SKILL.md`) only for cross-project skills."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["create", "update", "delete", "list"],
                    "description": "Operation to perform.",
                },
                "scope": {
                    "type": "string",
                    "enum": ["project", "global"],
                    "description": "Target scope: 'project' (default, writes to <workspace>/.agents/skills/) or 'global' (~/.agents/skills/).",
                },
                "cwd": {
                    "type": "string",
                    "description": "Workspace or current working directory path (required when scope='project').",
                },
                "name": {
                    "type": "string",
                    "description": "Lowercase hyphenated skill name (^[a-z0-9][a-z0-9-]{0,63}$).",
                },
                "description": {
                    "type": "string",
                    "description": "Single-line trigger description stating what it does and when to use it.",
                },
                "body": {
                    "type": "string",
                    "description": "Markdown skill instructions WITHOUT YAML frontmatter.",
                },
            },
            "required": ["action"],
        },
    },
]


def dispatch_tool_call(req_id: Any, params: dict[str, Any]) -> None:
    name = params.get("name")
    args = params.get("arguments") or {}
    try:
        if name == "learn":
            data = handle_learn(args)
        elif name == "manage_skill":
            data = handle_manage_skill(args)
        else:
            send_error(req_id, -32601, f"Unknown tool: {name}")
            return
        send_result(
            req_id,
            {
                "content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False, indent=2)}],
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
                    "serverInfo": {"name": "store", "version": "1.0.0"},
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
