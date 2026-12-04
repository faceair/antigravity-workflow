# Antigravity Workflow Plugins

**English** | [简体中文](./README.zh-CN.md)

A self-hosted suite of engineering plugins for [Antigravity](https://antigravity.google), combining **First-Principles Engineering Rules & an Independent Read-Only Reviewer (`workflow`)**, **Cross-Session Memory & Auto-Learn (`memory`)**, an **Isolated Container for Auto-Managed Skills (`learned-skills`)**, and a **Stateful Eval, Chrome Relay & Native Desktop Runtime (`runtime`)**.

> [!NOTE]
> This repository ships only the plugin code, installer, and scheduled automation templates. **No personal memory data (`~/.gemini/memory`) or learned skills (`learned-skills/skills/*`) are included**—you start with a clean slate and build your own knowledge base.

---

## 1. What Does This Setup Do?

Single-session coding agents commonly suffer from three failure modes: **patching on top of flawed code or shipping unverified changes**, **forgetting project conventions and pitfalls across sessions**, and **accumulating fragmented auto-generated skills that pollute hand-authored ones**. Together, these three plugins and two scheduled automations close the loop:

```mermaid
flowchart LR
    A["New Session<br/>PreInvocation Hook"] -->|Inject summary / global / learned| B["Main Agent<br/>workflow Engineering Rules"]
    B -->|Design / Pre-Delivery Gate| C["Read-Only Codex Reviewer<br/>reviewer_start / batch / resume"]
    C -->|P0-P1 Findings| B
    B -->|Attempt to Stop| D["Stop Hook 1<br/>Unfinished-Steps Guard"]
    D -->|All Steps Done| E["Stop Hook 2<br/>Auto-Learn Capture Turn"]
    E -->|Project Facts / Conventions| F["~/.gemini/memory/<br/>learned.md & global"]
    E -->|Repeatable Playbooks| G["learned-skills Plugin<br/>Isolated Skill Container"]
    H["Daily Automation<br/>Memory Consolidate"] -->|2-Phase Distill + Prune Stale| F
    I["Weekly Automation<br/>Skills Maintain"] -->|Audit Cost + Merge + Clean Shells| G
```

| Plugin | Components | Effect |
| :--- | :--- | :--- |
| **`workflow`** | Engineering rules + Read-only Codex Reviewer MCP + Unfinished-steps Stop hook | Enforces first-principles design and minimal-sound verification; invokes an independent read-only Codex reviewer before major deliveries; blocks premature stops while `update_steps` items remain unfinished. |
| **`memory`** | Session-start memory injection + Auto-Learn Stop hook + `learn`/`manage_skill` MCP + Maintenance skills | Automatically recalls project architecture, environment quirks, and user preferences; distills repeatable procedures into skills after substantive turns; supports offline consolidation and hygiene. |
| **`learned-skills`** | Empty container plugin for auto-managed skills | Physically isolates auto-generated skills from hand-authored or third-party skills (`~/.agents/skills`, etc.) so they can be audited, merged, or toggled as a single unit. |
| **`runtime`** | Retained JS/Py `eval` kernels + Chrome Relay `browser` prelude + Native desktop `computer` prelude | Persistent per-conversation JS/Python cells; drives real logged-in Chrome tabs via the Chrome Relay extension without restarting Chrome; automates native desktop apps via OS Accessibility (`AX`) and screenshots without stealing foreground focus. |

---

## 2. Plugin Breakdown

### 1. `workflow` (Workflow & Reviewer)

- **Engineering Rules (`rules/AGENTS.md`)**
  - First-principles design, straight core paths, empirical probing before refactoring, clean cutovers without legacy shims, and cheapest sound verification.
  - Defines subagent fan-out/reuse patterns (main owns design/contracts; parallel workers execute scoped file leases) and `reviewer` gate criteria.
- **Independent Read-Only Reviewer MCP (`mcp/reviewer_server.py` + `mcp/reviewer_prompt.md`)**
  - Zero-dependency Python stdio MCP server exposing `reviewer_start`, `reviewer_start_batch` (up to 6 concurrent subsystem/risk slices), and `reviewer_resume` (stateful re-review after fixes).
  - Runs `codex exec -s read-only` with host configs, memories, plugins, and hooks disabled, and extracts raw recent user turns (`<user_history>`) directly from Antigravity's `transcript.jsonl` so the reviewer verifies user intent independently.
- **Unfinished-Steps Guard (`hooks/stop_unfinished_steps.py`)**
  - `Stop` hook: when the agent tries to stop while `fullyIdle=true` (no active background tasks, subagents, or timers) yet `update_steps` still has `in_progress` or `pending` items, it injects a continuation prompt (capped at 2 retries per user turn to prevent loops).

### 2. `memory` (Memory & Auto-Learn)

- **Session-Start Injection (`hooks/session_start.py`)**
  - `PreInvocation` hook: fires once on the first turn of top-level user sessions, resolves the project memory directory from the Git root (`~/.gemini/memory/projects/<project>/`), injects `memory_summary.md` (or truncated `MEMORY.md`), `global/MEMORY.md`, and newest-first `learned.md` within a ~5,000-token (18,000-char) budget, and logs the session to `state/sessions.jsonl`.
- **Auto-Learn Capture (`hooks/stop_autolearn.py`)**
  - `Stop` hook: when a turn performs substantive work (default `>= 5` non-meta tool calls, no prior `learn`/`manage_skill` call in that turn, and no unfinished steps), triggers a brief automated capture turn so the agent can persist durable signal (or reply `No new memory.` and stop).
  - Configurable via env vars: `AUTOLEARN_AUTO_CONTINUE=false` to disable, `AUTOLEARN_MIN_TOOL_CALLS=5` to tune the threshold.
- **Memory & Skill Store MCP (`mcp/memory_server.py`)**
  - `learn`: writes single-line entries to project `learned.md` or global `MEMORY.md` (newest-first, deduplicated, secret-redacted for private keys/API keys/Bearer tokens, capped at 100 entries, atomic writes).
  - `manage_skill`: `create` / `update` / `delete` / `list` inside `learned-skills/skills/` with path-traversal guards, secret redaction, 64 KB cap, and conflict checks against user-authored skills.
- **Built-in Maintenance Skills**
  - `skills/memory-consolidate`: two-phase offline distillation (per-session extraction → cross-session merge into `MEMORY.md`, `memory_summary.md`, and `raw_memories.md`), automatic pruning of `/tmp` or deleted workspaces, **never overwrites `learned.md`**.
  - `skills/skills-maintain`: audits `learned-skills` description token footprint, removes dead shells and retired project-specific skills, and directly merges fragmented clusters (verifying body retention `>= 0.5`).

### 3. `learned-skills` (Learned Skills)

- Ships with only `plugin.json` and an empty `skills/` directory.
- Every skill created via `manage_skill` lands in `~/.gemini/config/plugins/learned-skills/skills/<skill-name>/SKILL.md` and is automatically discovered by Antigravity.

### 4. `runtime` (Eval, Browser Relay & Computer Use — MCP server `runtime_eval`)

- **Retained Dual-Language `eval` Kernels (`src/eval/`)**
  - Isolates persistent **Bun Worker VM (`js`)** and **`asyncio` Python (`py`)** kernels per `conversationId`, supporting top-level `await`, `%load`, `%pip install` / `%bun add`, `read`/`write`, inline image blocks, and 120s async slicing via `eval_wait`.
- **`browser` Prelude (Chrome Relay Extension Only, `src/browser/` + `browser-relay-extension/`)**
  - Bundles a standalone MV3 Chrome extension and Native Messaging host to drive real logged-in Chrome tabs (`browser.open`, `observe`, `ariaSnapshot`, CSS-pixel screenshot mapping, `tab.run`), leaving ordinary isolated browsing to Antigravity's built-in `browser` subagent.
- **`computer` Prelude (Native Desktop Control, `src/computer/` + `native/`)**
  - Standalone Rust N-API addon (`omp-desktop-natives`) providing `ScreenCaptureKit` capture, background non-activating window input (`SkyLight` on macOS), `AXUIElement` trees (`[ref=eN]`), model-aware `1280×896` coordinate-safe image caps, physical `Esc` emergency stop, and crash-safe input release.
- **Lifecycle Hooks (`hooks/lifecycle.py`)**
  - Enforces host-bound `conversationId`/`cwd`/`modelName` routing across `PreInvocation` and `PreToolUse` (lifting `Esc` locks on new user input), prompts for runtime confirmation before any foreground desktop takeover or macOS menu-opening action, and releases display-sleep assertions on `Stop`.

---

## 3. Installation & Configuration

### Prerequisites

1. **Antigravity** (with `~/.gemini/config/plugins/` plugin discovery and `sidecars/` scheduled automations).
2. **Python 3.9+** (standard library only for hooks and core MCP servers).
3. **Bun + Rust (`cargo`)** (required to build `runtime`; automatically skipped if absent or if `--skip-omp-runtime` is passed).
4. **Codex CLI** (only required for the `workflow` Reviewer MCP): install and authenticate `codex` (auto-discovered from `PATH`, `~/.local/bin/codex`, or `/opt/homebrew/bin/codex`).

### Quick Install

```bash
git clone https://github.com/faceair/antigravity-workflow.git
cd antigravity-workflow

# Install all plugins (workflow, memory, learned-skills, and runtime)
./install.sh

# Also stage the Chrome Relay extension and register its Native Messaging host
./install.sh --with-browser-relay

# Or also install the two scheduled automation templates (customize --tz with your IANA timezone)
./install.sh --with-automations --tz Asia/Shanghai
```

Plugins are installed into `~/.gemini/config/plugins/` and load automatically on the next turn without restarting Antigravity. You can inspect or toggle `workflow`, `memory`, and `learned-skills` individually in Antigravity's **Customizations** page.

### Optional: Customize the Reviewer Model or Binary

Edit `env` in `~/.gemini/config/plugins/workflow/mcp_config.json`:

```json
{
  "mcpServers": {
    "reviewer": {
      "command": "sh",
      "args": [
        "-c",
        "exec python3 \"${PLUGIN_ROOT:-$HOME/.gemini/config/plugins/workflow}/mcp/reviewer_server.py\""
      ],
      "env": {
        "CODEX_BIN": "/path/to/codex",
        "REVIEWER_MODEL": "gpt-6.2-sol",
        "REVIEWER_EFFORT": "medium"
      }
    }
  }
}
```

> [!TIP]
> Set `REVIEWER_MODEL` to a model supported by your local Codex CLI (e.g., `gpt-5.4`, `o3`, or your custom alias). If you do not use Codex, remove `plugins/workflow/mcp_config.json` or disable `workflow_reviewer` in MCP settings.

---

## 4. Daily Usage

Most features work **automatically** once enabled:

1. **Start a conversation in any project**: `memory` injects prior project summary and lessons on turn 1; `workflow` rules govern design, delegation, and verification.
2. **Design reviews, code reviews, and triage**:
   - Ask for an early design review (`reviewer_start(mode="design")`) when comparing architectures.
   - Before committing multi-file refactors or high-risk changes, the agent invokes `reviewer_start` / `reviewer_start_batch`, fixes accepted `P0–P1` findings, and verifies via `reviewer_resume`.
   - When stuck on a hard bug, invoke `reviewer_start(mode="triage")` for an independent second opinion.
3. **Explicit memory & skill capture**:
   - In addition to automatic end-of-turn Auto-Learn, you can say directly:
     - *"Remember this build quirk in project memory"* → calls `learn` (`scope="project"`).
     - *"Remember globally that I prefer concise replies and never auto-push"* → calls `learn(scope="global")`.
     - *"Turn this deployment runbook into a reusable skill"* → calls `manage_skill`.
4. **Manual maintenance**:
   - Ask the agent anytime to *"run `memory-consolidate`"* or *"run `skills-maintain` to audit `learned-skills`"*.

---

## 5. Setting Up Scheduled Automations

To keep long-term memory fresh and prevent `learned-skills` from growing unbounded, set up two background scheduled automations (Antigravity Sidecar Schedules):

| Automation | Default Cadence | Purpose |
| :--- | :--- | :--- |
| **Memory Consolidate** | Daily at `03:00` | Scans `sessions.jsonl` for unprocessed sessions (skipping sessions active within the last hour), runs 2-phase distillation into `MEMORY.md` and `memory_summary.md`, prunes `/tmp` or deleted workspaces, and **never overwrites `learned.md`**. |
| **Skills Maintain** | Sundays at `04:00` | Measures `learned-skills` description token cost, deletes dead shells and retired project-specific skills whose referenced local paths no longer exist, merges fragmented clusters (`body_bytes/source_bytes >= 0.5`), and **never touches user-authored skills**. |

### Option A: Install Templates via Script (Recommended)

1. Run the installer with `--with-automations` and your IANA timezone (e.g., `Asia/Shanghai`, `America/New_York`, `Europe/London`):

   ```bash
   ./install.sh --with-automations --tz Asia/Shanghai
   ```

   This renders [automations/memory-consolidate.sidecar.json](./automations/memory-consolidate.sidecar.json) and [automations/skills-maintain.sidecar.json](./automations/skills-maintain.sidecar.json) with your `$HOME`, `python3` path, and timezone into:
   - `~/.gemini/config/sidecars/memory-consolidate/sidecar.json`
   - `~/.gemini/config/sidecars/skills-maintain/sidecar.json`

2. Open Antigravity's **Automations** dashboard, review the least-privilege `agent_permissions.access_grants` for **`Memory Consolidate`** and **`Skills Maintain`**, and toggle them on.

> [!TIP]
> To run background maintenance on a lighter model, append `"--model=<model-name>"` right after `"new-conversation"` in `args` inside `sidecar.json`.

### Option B: Create Interactively with `/automation`

Type `/automation` in Antigravity and follow the prompts to create each scheduled task with your preferred cadence and an interactive test run:

1. **Memory Consolidate** (suggested: daily at 3:00 AM):
   > Read and follow `~/.gemini/config/plugins/memory/skills/memory-consolidate/SKILL.md`. Run `python3 ~/.gemini/config/plugins/memory/skills/memory-consolidate/scripts/prepare_consolidation.py --min-idle-hours 1 --prune-missing` to prune missing/tmp project memories and collect pending sessions. If none exist, report briefly and stop. Otherwise run Phase 1 and Phase 2 to update each affected project's `MEMORY.md`, `memory_summary.md`, and `raw_memories.md` (redacting secrets, never overwriting `learned.md`), then advance `watermark.json` with `--mark-done <maxMtime>`.
2. **Skills Maintain** (suggested: Sundays at 4:00 AM):
   > Read and follow `~/.gemini/config/plugins/memory/skills/skills-maintain/SKILL.md` to audit and maintain `~/.gemini/config/plugins/learned-skills/skills` (no tarball backups; never modify user-authored skills). Measure description footprint, remove dead shells, prune project-specific skills whose referenced local repository paths are all verified missing on disk (keeping general skills untouched), directly merge clearly fragmented clusters (verifying `body_bytes/source_bytes >= 0.5` and preserving `scripts/`), verify frontmatter integrity, and output a concise summary.

Enable both tasks in the **Automations** dashboard once created.

---

## 6. Repository Layout

```text
.
├── README.md                                 # English documentation
├── README.zh-CN.md                           # Chinese documentation
├── install.sh                                # Idempotent installer (supports --with-automations)
├── automations/                              # Antigravity scheduled automation templates
│   ├── memory-consolidate.sidecar.json
│   └── skills-maintain.sidecar.json
└── plugins/
    ├── workflow/                             # Engineering rules + Read-only Codex Reviewer MCP + Stop guard
    │   ├── plugin.json
    │   ├── hooks.json
    │   ├── mcp_config.json
    │   ├── rules/AGENTS.md
    │   ├── hooks/stop_unfinished_steps.py
    │   └── mcp/
    │       ├── reviewer_server.py
    │       └── reviewer_prompt.md
    ├── memory/                               # Memory injection + Auto-Learn + Maintenance skills
    │   ├── plugin.json
    │   ├── hooks.json
    │   ├── mcp_config.json
    │   ├── rules/AGENTS.md
    │   ├── hooks/
    │   │   ├── common.py
    │   │   ├── session_start.py
    │   │   └── stop_autolearn.py
    │   ├── mcp/memory_server.py
    │   └── skills/
    │       ├── memory-consolidate/
    │       │   ├── SKILL.md
    │       │   └── scripts/prepare_consolidation.py
    │       └── skills-maintain/
    │           └── SKILL.md
    ├── learned-skills/                       # Isolated container for auto-managed skills (empty shell)
    │   ├── plugin.json
    │   └── skills/.gitkeep
    └── runtime/                              # Retained JS/Py Eval + Chrome Relay + Native Desktop runtime
        ├── plugin.json
        ├── hooks.json
        ├── mcp_config.json
        ├── rules/AGENTS.md
        ├── hooks/lifecycle.py
        ├── src/                              # MCP Server, Session Router, Eval/Browser/Computer runtimes
        ├── browser-relay-extension/          # Standalone MV3 Chrome Relay extension
        └── native/                           # Standalone Rust N-API desktop addon
```
