---
name: memory-consolidate
description: >-
  Distill recorded Antigravity sessions into project MEMORY.md and memory_summary.md
  without touching learned.md.
---

# Memory Consolidate

Two-phase offline memory consolidation over `~/.gemini/memory/` so even fast-closed sessions are distilled into durable project memory.

## Steps

1. **Collect pending sessions & prune missing projects**:
   ```bash
   python3 ~/.gemini/config/plugins/memory/skills/memory-consolidate/scripts/prepare_consolidation.py --prune-missing
   ```
   This automatically deletes memories for `/tmp` or deleted workspaces (`prunedProjects`). If `projects` is empty, report any `prunedProjects` (or "No pending sessions to consolidate") and stop.

2. **Phase 1 — Per-session extraction**:
   For each session in `projects[name]`, extract only durable technical signal (constraints, architectural decisions, workflows, pitfalls, resolved failures; skip transient chatter) into:
   - `rollout_summary`: compact 2–4 sentence synopsis
   - `raw_memory`: detailed durable blocks worth remembering

3. **Phase 2 — Cross-session consolidation (per project `name`)**:
   Read existing `~/.gemini/memory/projects/<name>/MEMORY.md` (if any) and merge with new Phase 1 outputs:
   - Update `~/.gemini/memory/projects/<name>/MEMORY.md` (preserve valid prior themes, remove stale guidance, keep under ~8 KB, redact secrets).
   - Update `~/.gemini/memory/projects/<name>/memory_summary.md` (compact 1–2 paragraph guidance for `SessionStart` injection).
   - Append Phase 1 `raw_memory` blocks to `~/.gemini/memory/projects/<name>/raw_memories.md`.
   - **NEVER overwrite `learned.md`**.

4. **Advance watermark**:
   ```bash
   python3 ~/.gemini/config/plugins/memory/skills/memory-consolidate/scripts/prepare_consolidation.py --mark-done <maxMtime>
   ```
