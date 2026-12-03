#!/usr/bin/env python3
"""Prepare compacted session transcripts for two-phase memory consolidation."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

MEMORY_ROOT = Path(os.environ.get("MEMORY_ROOT", str(Path.home() / ".gemini" / "memory"))).expanduser()
STATE_DIR = MEMORY_ROOT / "state"
SESSIONS_PATH = STATE_DIR / "sessions.jsonl"
WATERMARK_PATH = STATE_DIR / "watermark.json"

MAX_SESSION_CHARS = 16000


def load_watermark() -> float:
    if not WATERMARK_PATH.is_file():
        return 0.0
    try:
        data = json.loads(WATERMARK_PATH.read_text(encoding="utf-8"))
        return float(data.get("lastProcessedMtime", 0.0))
    except Exception:
        return 0.0


def save_watermark(mtime: float) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    payload = {
        "lastProcessedMtime": mtime,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }
    WATERMARK_PATH.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def compact_transcript(transcript_path: Path) -> str:
    rows_by_step: dict[int, dict[str, Any]] = {}
    try:
        with transcript_path.open("r", encoding="utf-8", errors="replace") as f:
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
        return ""

    if not any(obj.get("type") == "USER_INPUT" for obj in rows_by_step.values()):
        return ""

    chunks: list[str] = []
    for step in sorted(rows_by_step):
        obj = rows_by_step[step]
        t = obj.get("type")
        if t == "USER_INPUT":
            raw = str(obj.get("content") or "")
            m = re.search(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", raw, re.DOTALL)
            txt = (m.group(1) if m else raw).strip()
            if txt:
                chunks.append(f"[USER] {txt[:2000]}")
        elif t == "PLANNER_RESPONSE":
            tools = []
            for tc in obj.get("tool_calls") or []:
                if isinstance(tc, dict):
                    n = tc.get("name") or tc.get("tool_name")
                    if n:
                        tools.append(str(n))
            if tools:
                chunks.append(f"[TOOLS] {', '.join(tools)}")
            # Some transcripts store assistant text under content or response
            resp = obj.get("content") or obj.get("response") or ""
            if isinstance(resp, str) and resp.strip():
                chunks.append(f"[ASSISTANT] {resp.strip()[:2000]}")

    joined = "\n".join(chunks)
    if len(joined) > MAX_SESSION_CHARS:
        joined = joined[-MAX_SESSION_CHARS:]
    return joined


def prune_missing_projects() -> list[dict[str, str]]:
    projects_dir = MEMORY_ROOT / "projects"
    if not projects_dir.is_dir():
        return []
    pruned: list[dict[str, str]] = []
    for d in sorted(projects_dir.iterdir()):
        if not d.is_dir():
            continue
        ws = ""
        mf = d / "meta.json"
        if mf.is_file():
            try:
                val = json.loads(mf.read_text(encoding="utf-8")).get("workspace")
                if isinstance(val, str):
                    ws = val
            except Exception:
                pass
        is_tmp = d.name == "tmp" or (
            bool(ws) and (ws == "/tmp" or ws.startswith("/tmp/") or ws.startswith("/private/tmp/"))
        )
        is_missing = bool(ws) and not Path(ws).is_dir()
        if is_tmp or is_missing:
            shutil.rmtree(d)
            pruned.append({"project": d.name, "workspace": ws})
    return pruned


def main() -> None:
    parser = argparse.ArgumentParser(description="Prepare pending sessions for memory consolidation.")
    parser.add_argument("--project", help="Filter to a specific project slug")
    parser.add_argument("--min-idle-hours", type=float, default=0.0, help="Skip sessions modified more recently than N hours")
    parser.add_argument("--max-age-days", type=float, default=30.0, help="Skip sessions older than N days")
    parser.add_argument("--prune-missing", action="store_true", help="Delete project memories for /tmp or missing workspace directories")
    parser.add_argument("--mark-done", type=float, help="Advance watermark.json to this epoch timestamp and exit")
    args = parser.parse_args()

    if args.mark_done is not None:
        save_watermark(args.mark_done)
        print(json.dumps({"markedDone": args.mark_done}))
        return

    pruned: list[dict[str, str]] = prune_missing_projects() if args.prune_missing else []

    if not SESSIONS_PATH.is_file():
        out: dict[str, Any] = {"projects": {}, "maxMtime": 0.0}
        if args.prune_missing:
            out["prunedProjects"] = pruned
        print(json.dumps(out))
        return

    watermark = load_watermark()
    now = time.time()
    min_idle_sec = args.min_idle_hours * 3600.0
    max_age_sec = args.max_age_days * 86400.0

    latest_by_conv: dict[str, dict[str, Any]] = {}
    with SESSIONS_PATH.open("r", encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            cid = ev.get("conversationId")
            if cid:
                latest_by_conv[cid] = ev

    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    max_mtime = watermark

    for cid, ev in latest_by_conv.items():
        project = ev.get("project") or ev.get("slug")
        tpath_str = ev.get("transcriptPath")
        if not project or not tpath_str:
            continue
        if args.project and project != args.project:
            continue
        tpath = Path(tpath_str)
        if not tpath.is_file():
            continue
        mtime = tpath.stat().st_mtime
        if mtime <= watermark:
            continue
        if (now - mtime) < min_idle_sec or (now - mtime) > max_age_sec:
            continue
        compacted = compact_transcript(tpath)
        if not compacted:
            continue
        if mtime > max_mtime:
            max_mtime = mtime
        grouped[project].append(
            {
                "conversationId": cid,
                "workspace": ev.get("workspace"),
                "mtime": mtime,
                "transcript": compacted,
            }
        )

    out_final: dict[str, Any] = {"projects": grouped, "maxMtime": max_mtime}
    if args.prune_missing:
        out_final["prunedProjects"] = pruned
    print(json.dumps(out_final, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
