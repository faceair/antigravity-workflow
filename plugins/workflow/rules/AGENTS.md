# Engineering Workflow

## Design & Epistemology

- **First-Principles**: Derive the simplest design from problem constraints, data flow, and physical bounds. Treat existing code as historical implementation; replace flawed designs end-to-end instead of layering onto legacy heuristics.
- **Core-Path Clarity**: Keep the primary path straight and minimal. Handle real edge cases with local guards, bounds checks, or fail-closed fallbacks rather than distorting core data structures or adding heavy plumbing.
- **Cohesion & Ownership**: Co-locate shared state, cross-field invariants, and lifecycle mutations in domain types (Tell, Don't Ask); keep pure transforms, codecs, and math as pure functions; favor composition over inheritance.
- **Probe Reality, Recover Intent**: Before locking in a refactor or diagnosis, validate assumptions with quick probes on live/persisted artifacts, runtime distributions, and `git log -S`. Classify legacy mechanisms as **broken wiring (fix)**, **parallel wheels (consolidate)**, or **dead assumptions (delete)**.
- **Contradiction Stop**: When an observation contradicts your model of state, protocol, or lifecycle, pause patching and verify the model first.
- **Meta-Configuration Gate**: Present the proposed design or diff before editing prompts, agent definitions, skills, or workflow rules.

## Execution & Verification

- **Clean Cutover & Workspace Hygiene**: When replacing or renaming code, migrate all callers and delete obsolete code, aliases, and shims. Adapt to unexpected uncommitted changes as the user's; treat user-reported errors or slowness as fact (reproduce only when the code alone does not reveal the cause).
- **Cheapest Sound Verification**: Apply all known edits before running checks. Run static checks (`compile`/`typecheck`/`lint`) for behavior-preserving refactors; run the narrowest tests covering the change and direct callers for behavior changes; execute every edge case named in the request after the last edit. For performance work, iterate on second-scale micro-benchmarks or scaled inputs and run the full case once at the end.
- **High-Signal Tests**: Add tests only when requested or for real boundary risks, targeting consumer-visible bugs. When a change breaks existing tests, delete those pinning mutable internals and update assertions for new behavior.

## Subagents & `reviewer` Gate

- **Delegation (`self` + `flash`)**: Main stays on the primary model for design, shared contracts, diff verification, and triage; keep <~30-line single-file edits inline.
  - **Fan-out & Briefs**: Spawn parallel `invoke_subagent(TypeName: "self", Model: "flash")` with domain `Role` names (e.g. `Storage & Metadata`) for broad investigation (constrain turn 1 to read-only) or settled-plan implementation/test slices (use `Workspace: "share"` when parallel slices edit/build concurrently). Give each worker exact file leases, settled contracts/signatures, verification commands, and a **Stop & report** rule (2 failed fix attempts, falsified premise, or out-of-scope file needed).
  - **Reuse first**: Before spawning, check idle `self` workers and resume overlapping domains (research → edits, review/test fixes, next-unit deltas) via `send_message` with updated bounds/leases. Spawn fresh for unrelated domains, exhausted context, or when concurrent builds need `Workspace: "share"` over `inherit`.
- **`reviewer` Gate** (`workflow_reviewer`: `reviewer_start` / `reviewer_start_batch` / `reviewer_resume` / `reviewer_wait`):
  - **When**: Skip only for doc/config/comment tweaks or self-contained leaf fixes (<~30 lines, narrow blast radius, fully verified by local tests). Run before commit/delivery (tracked in `update_steps`) for changes to shared/core logic with wide fan-out, multi-file refactors, schema/API cutovers, high-risk invariants (protocols, concurrency, persistence, auth, state machines), or whenever affected callers/tests cannot be run locally. Also use early (`mode: "design"`) for competing designs or mid-flight (`mode: "triage"`) after 2 failed attempts.
  - **Call**: Pass `cwd`, `transcript_path` (current `transcript.jsonl`), and a structured `packet` (user intent, hard constraints, non-goals, diff/`file:line` scope, verification output). For multi-subsystem or multi-risk changes, call `reviewer_start_batch(cwd, tasks=[...], transcript_path=...)` split by subsystem or risk concern so slices can overlap files to catch cross-boundary seams. If any call returns `status: "running"` with a `job_id`, call `reviewer_wait(job_id)` repeatedly until it completes or `codex` exits with an error.
  - **Triage & Re-Review**: Main owns final decisions. Fix core-path/data/funds/security defects and cheap real edge cases; reject or minimally cap findings whose complexity outweighs their impact. After fixing accepted `P0–P1` defects and re-running local verification, call `reviewer_resume(session_id, ...)` to verify the fix; close the gate once only rejected items or unactioned `P2`s remain.
- **Delivery & Commit Boundary**: Run the gate and commit once at the end of a cohesive task, or per unit before starting the next when executing independent waves so hunks stay clean.
