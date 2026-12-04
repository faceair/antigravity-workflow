# oh-my-antigravity

**English** | [简体中文](./README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A self-hosted suite of engineering plugins for [Antigravity](https://antigravity.google) that turns it into a disciplined, stateful, cross-session engineering environment:

- **`workflow`** — First-principles engineering rules, scoped `worker` subagent, independent read-only Codex reviewer, and unfinished-steps guard.
- **`memory`** — Cross-session project memory injection, end-of-turn Auto-Learn capture, and scheduled consolidation/maintenance skills.
- **`learned-skills`** — Isolated container plugin for auto-managed skills so generated playbooks never pollute hand-authored ones.
- **`runtime`** — Retained Python/JS `eval` kernels, real-Chrome Browser Relay automation, and native desktop Computer Use (`runtime_eval`).

> [!NOTE]
> This repository ships only plugin code, installer, and automation templates. **No personal memory (`~/.gemini/memory`) or learned skills (`learned-skills/skills/*`) are included**—you start with a clean slate.

---

## 1. Architecture & Closed Loop

```mermaid
flowchart LR
    A["New Session<br/>PreInvocation Hooks"] -->|Project memory + workflow rules| B["Main Agent<br/>workflow + runtime_eval"]
    B -->|Scoped slices + Post-Impl Self-Review| W["Worker Subagent<br/>agents/worker.md"]
    B -->|Design / Pre-Delivery Gate| C["Read-Only Codex Reviewer<br/>reviewer_start / batch / resume"]
    C -->|P0-P1 Findings| B
    B -->|Attempt to Stop| D["Stop Hook 1<br/>Unfinished-Steps Guard"]
    D -->|All Steps Done| E["Stop Hook 2<br/>Auto-Learn Capture Turn"]
    E -->|Facts & Conventions| F["~/.gemini/memory/<br/>learned.md & global"]
    E -->|Repeatable Playbooks| G["learned-skills Plugin<br/>Isolated Skill Container"]
    H["Daily Automation<br/>Memory Consolidate"] -->|2-Phase Distill + Prune| F
    I["Weekly Automation<br/>Skills Maintain"] -->|Audit + Merge + Clean| G
```

| Plugin | Components | What It Does |
| :--- | :--- | :--- |
| **`workflow`** | Top-level workflow rules hook + `worker` subagent + Read-only Codex Reviewer MCP + Unfinished-steps Stop hook | Enforces first-principles design, post-impl self-review, and minimal-sound verification; invokes an isolated read-only Codex reviewer before major deliveries; blocks premature stops while `update_steps` items remain unfinished. |
| **`memory`** | Session-start memory injection + Auto-Learn Stop hook + `learn`/`manage_skill` MCP + Maintenance skills | Recalls project architecture, pitfalls, and preferences on turn 1; captures durable lessons and repeatable playbooks after substantive turns; distills and prunes memory offline. |
| **`learned-skills`** | Empty container plugin (`skills/`) | Physically isolates auto-generated skills from hand-authored/third-party skills (`~/.agents/skills`, etc.) so they can be audited, merged, or toggled as one unit. |
| **`runtime`** | Retained Py/JS `eval` kernels + Chrome Relay `browser` prelude + Native desktop `computer` prelude + Lifecycle hook | Keeps variables, imports, and handles alive per conversation; drives real logged-in Chrome tabs without restarting Chrome; automates native desktop apps via OS Accessibility (`AX`), native menus, and screenshots. |

---

## 2. Plugin Breakdown

### 1. `workflow` (Workflow & Reviewer)

- **Top-Level Engineering Rules (`hooks/inject_workflow.py` + `prompts/workflow_rules.md`)**
  - Injected on turn 0 of top-level user sessions only (avoiding prompt bloat inside subagents). Covers first-principles design, empirical probing, clean cutovers, cheapest sound verification, and the reviewer gate.
- **Scoped Coding Worker (`agents/worker.md`)**
  - Tool-isolated subagent (`read_file`, `edit_file`, `write_file`, `run_command`, `manage_task`, `search_web`) for parallel investigation, file-leased implementation slices, and a dedicated post-impl self-review turn (independent of whether `reviewer` runs).
- **Independent Read-Only Reviewer MCP (`mcp/reviewer_server.py` + `mcp/reviewer_prompt.md`)**
  - Zero-dependency Python stdio MCP server exposing `reviewer_start`, `reviewer_start_batch` (up to 6 concurrent subsystem/risk slices), `reviewer_resume`, and `reviewer_wait` (120s sync fast-path + polling to bypass Antigravity's 3-minute MCP call limit).
  - Runs `codex exec -s read-only` with host configs/memories/plugins/hooks disabled and extracts recent raw user turns (`<user_history>`) from `transcript.jsonl` to independently verify intent.
- **Unfinished-Steps Guard (`hooks/stop_unfinished_steps.py`)**
  - `Stop` hook: when the agent tries to stop while `fullyIdle=true` yet `update_steps` still has `in_progress` or `pending` items, injects a continuation prompt (capped at 2 retries per user turn).

### 2. `memory` (Memory & Auto-Learn)

- **Session-Start Injection (`hooks/session_start.py`)**
  - Fires once on turn 0 of top-level user sessions, resolves the Git-root project memory dir (`~/.gemini/memory/projects/<project>/`), injects `memory_summary.md` (or truncated `MEMORY.md`), `global/MEMORY.md`, and newest-first `learned.md` within a ~5,000-token (18,000-char) budget, and logs sessions to `state/sessions.jsonl`.
- **Auto-Learn Capture (`hooks/stop_autolearn.py`)**
  - Fires on `Stop` after substantive turns (default `>= 5` non-meta tool calls, no prior `learn`/`manage_skill` call, no unfinished steps) so the agent saves durable signal or replies `No new memory.` and stops.
  - Tunable via `AUTOLEARN_AUTO_CONTINUE=false` and `AUTOLEARN_MIN_TOOL_CALLS=5`.
- **Memory & Skill Store MCP (`mcp/memory_server.py`)**
  - `learn`: appends single-line, deduplicated, secret-redacted entries to project `learned.md` or global `MEMORY.md` (capped at 100 entries, atomic writes).
  - `manage_skill`: `create` / `update` / `delete` / `list` inside `learned-skills/skills/` with path-traversal guards, secret redaction, 64 KB cap, and collision checks against user-authored skills.
- **Maintenance Skills (`skills/memory-consolidate`, `skills/skills-maintain`)**
  - Two-phase offline memory distillation (never overwrites `learned.md`) and skill footprint auditing/cluster merging (never touches user-authored skills).

### 3. `learned-skills` (Learned Skills)

- Contains only `plugin.json` and an empty `skills/` directory. Skills created by `manage_skill` land in `~/.gemini/config/plugins/learned-skills/skills/<skill-name>/SKILL.md` and are auto-discovered by Antigravity.

### 4. `runtime` (Eval, Browser Relay & Computer Use — MCP `runtime_eval`)

- **Retained Dual-Language `eval` Kernels (`src/eval/`)**
  - Per-conversation **Python (`py`, `asyncio` subprocess)** and **JS (`js`, Bun Worker VM)** kernels with top-level `await`, `%load`, `%pip install` / `%bun add`, `read`/`write`/`env`, inline image blocks, and 120s async slicing via `eval_wait`.
  - Python resolves environments automatically (`VIRTUAL_ENV` → project `.venv`/`venv` → managed venv → system `python3`, falling back to `uv pip` when `pip` is absent) and runs in the active workspace `cwd`. JS exposes `cwd()` alongside async `read()`/`write()` for workspace-relative paths.
- **`browser` Prelude (`src/browser/` + `browser-relay-extension/`)**
  - Standalone MV3 Chrome extension + Native Messaging host to drive real logged-in Chrome tabs (`browser.open`, `observe`, `ariaSnapshot`, `evaluate`, CSS-pixel screenshots, `tab.run`), leaving ordinary isolated previews to Antigravity's built-in `browser` subagent.
- **`computer` Prelude (`src/computer/` + `native/`)**
  - Standalone Rust N-API addon (`omp-desktop-natives`) providing `ScreenCaptureKit` capture, non-activating background window input (`SkyLight` on macOS), `AXUIElement` trees (`[ref=eN]`), native menu bar access (`win.menu.items()`/`select()`), model-aware coordinate-safe capture caps (`1280×896` for Claude/auto), and crash-safe input release.
- **Lifecycle Hook (`hooks/lifecycle.py`)**
  - Binds `conversationId`/`cwd`/`modelName` across `PreInvocation` and `PreToolUse` for multi-session isolation, and releases display-sleep assertions and desktop control leases on `Stop`.

---

## 3. Installation & Setup

### Prerequisites

1. **Antigravity** (with `~/.gemini/config/plugins/` plugin discovery and `sidecars/` scheduled automations).
2. **Python 3.9+** (standard library only for hooks and core MCP servers).
3. **Bun + Rust (`cargo`)** (only required to build `runtime`; automatically skipped if absent or if `--skip-runtime` is passed).
4. **Codex CLI** (only required for the `workflow` Reviewer MCP): install and authenticate `codex` (auto-discovered from `PATH`, `~/.local/bin/codex`, or `/opt/homebrew/bin/codex`).

### Quick Install

```bash
git clone https://github.com/faceair/oh-my-antigravity.git
cd oh-my-antigravity

# Install all plugins (workflow, memory, learned-skills, runtime)
./install.sh

# Also stage the Chrome Relay extension and register its Native Messaging host
./install.sh --with-browser-relay

# Also install scheduled automation templates (customize --tz with your IANA timezone)
./install.sh --with-automations --tz Asia/Shanghai
```

Plugins install into `~/.gemini/config/plugins/` and load automatically on the next turn. You can inspect or toggle `workflow`, `memory`, `learned-skills`, and `runtime` individually in Antigravity's **Customizations** page.

### First-Time Setup for `runtime`

#### 1. Chrome Relay Extension (for `browser`)

After running `./install.sh --with-browser-relay`:
1. Open `chrome://extensions` in your regular Chrome browser and enable **Developer mode**.
2. Click **Load unpacked** and select `~/.gemini/omp-runtime/browser-relay/extension`.

#### 2. macOS Permissions (for `computer`)

Open **System Settings → Privacy & Security** and grant **Antigravity** both permissions:
1. **Screen & System Audio Recording** — enable Antigravity.
2. **Accessibility** — if Antigravity is not listed, click **`+`** at the bottom-left and add `/Applications/Antigravity.app`, then toggle it on.
3. **Fully quit and restart Antigravity (`Cmd + Q`)** — macOS TCC caches Accessibility status until the host app restarts.

#### 3. Verify Installation

Start a new Antigravity conversation and ask it to run `runtime_status`. Confirm:
- `runtimes.js.available: true` and `runtimes.py.available: true`
- `browser.relayEndpoints[0].ready: true` (when Chrome is open with the extension loaded)
- `computer.capabilities`: `capturePermission`, `inputPermission`, and `axPermission` are all `"granted"`

### Optional: Customize the Codex Reviewer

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
> Set `REVIEWER_MODEL` to a model supported by your local Codex CLI. If you do not use Codex, remove `plugins/workflow/mcp_config.json` or disable `workflow_reviewer` in MCP settings.

---

## 4. Daily Usage

Most capabilities activate **automatically**:

- **Engineering & Reviews (`workflow`)**
  - Open any project: workflow rules guide design, parallel `worker` delegation, post-impl self-review, and verification.
  - Use `reviewer_start(mode="design")` for architecture trade-offs, `reviewer_start` / `reviewer_start_batch` + `reviewer_resume` before shipping multi-file/high-risk changes, and `reviewer_start(mode="triage")` when stuck on a bug.
- **Memory & Skills (`memory` + `learned-skills`)**
  - Turn 1 automatically injects project summary, global preferences, and recent `learned.md` lessons; substantive turns trigger Auto-Learn on stop.
  - Explicitly say *"Remember this quirk in project memory"* (`learn`), *"Remember globally that..."* (`learn(scope="global")`), or *"Turn this runbook into a skill"* (`manage_skill`).
- **Stateful Eval, Real Chrome & Desktop (`runtime`)**
  - **Python `eval`** handles large logs, CSV/JSON/SQLite/binary analysis, and multi-file scripts while keeping data in memory across cells (pass `timeout: 0` for computations longer than the 30s default so they slice into `eval_wait`).
  - **JS `eval` + `browser`** automates authenticated pages in your real Chrome via dedicated background tabs (`await browser.open({ name, url })`).
  - **JS `eval` + `computer`** controls native macOS apps via AX trees, native menu bars (`win.menu.select`), and screenshots.

---

## 5. Scheduled Automations

To keep memory concise and prevent `learned-skills` from fragmenting, enable the two Antigravity Sidecar Schedules:

| Automation | Default Cadence | Purpose |
| :--- | :--- | :--- |
| **Memory Consolidate** | Daily at `03:00` | Distills unprocessed sessions (idle `>= 1h`) into `MEMORY.md` and `memory_summary.md`, prunes `/tmp` or deleted workspaces, and **never overwrites `learned.md`**. |
| **Skills Maintain** | Sundays at `04:00` | Audits `learned-skills` token cost, removes dead shells and retired project-specific skills, merges fragmented clusters (`>= 50%` body retention), and **never touches user-authored skills**. |

### Option A: Install via Script (Recommended)

```bash
./install.sh --with-automations --tz Asia/Shanghai
```

This renders [automations/memory-consolidate.sidecar.json](./automations/memory-consolidate.sidecar.json) and [automations/skills-maintain.sidecar.json](./automations/skills-maintain.sidecar.json) into `~/.gemini/config/sidecars/`. Open Antigravity's **Automations** dashboard, review `agent_permissions.access_grants`, and toggle both on.

> [!TIP]
> To run maintenance on a lighter model, append `"--model=<model-name>"` after `"new-conversation"` in `args` inside `sidecar.json`.

### Option B: Create Interactively with `/automation`

Type `/automation` in Antigravity to create each schedule interactively, pointing them at `~/.gemini/config/plugins/memory/skills/memory-consolidate/SKILL.md` and `~/.gemini/config/plugins/memory/skills/skills-maintain/SKILL.md`, then enable them in the **Automations** dashboard.

---

## 6. Repository Layout

```text
.
├── LICENSE                                   # MIT License
├── THIRD-PARTY-NOTICES.md                    # Upstream oh-my-pi provenance & MIT notice
├── README.md                                 # English documentation
├── README.zh-CN.md                           # Chinese documentation
├── install.sh                                # Idempotent installer (--with-browser-relay, --with-automations, --skip-runtime)
├── automations/                              # Antigravity scheduled automation templates
│   ├── memory-consolidate.sidecar.json
│   └── skills-maintain.sidecar.json
└── plugins/
    ├── workflow/                             # Engineering rules hook + worker agent + Codex reviewer + stop guard
    │   ├── plugin.json
    │   ├── hooks.json
    │   ├── mcp_config.json
    │   ├── agents/worker.md
    │   ├── prompts/workflow_rules.md
    │   ├── hooks/
    │   │   ├── inject_workflow.py
    │   │   └── stop_unfinished_steps.py
    │   └── mcp/
    │       ├── reviewer_server.py
    │       └── reviewer_prompt.md
    ├── memory/                               # Memory injection + Auto-Learn + offline consolidation & skill hygiene
    │   ├── plugin.json
    │   ├── hooks.json
    │   ├── mcp_config.json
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
    └── runtime/                              # Retained Py/JS Eval + Chrome Relay + Native Desktop runtime
        ├── plugin.json
        ├── hooks.json
        ├── mcp_config.json
        ├── package.json
        ├── rules/AGENTS.md
        ├── hooks/lifecycle.py
        ├── src/                              # MCP Server, Session Router, Eval/Browser/Computer runtimes
        ├── browser-relay-extension/          # Standalone MV3 Chrome Relay extension
        └── native/                           # Standalone Rust N-API desktop addon
```

---

## 7. License & Upstream Attribution

- Licensed under the **[MIT License](./LICENSE)**.
- `plugins/runtime` adapts portions of **[oh-my-pi](https://github.com/can1357/oh-my-pi)** (MIT License) based on upstream commit **`1daee4116c708ae4ec8e2e3669de139a9489adb8`** (`v19.4.1-829-g1daee4116c`, `2026-12-03`). See [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md) for the exact upstream baseline and local adaptations.
