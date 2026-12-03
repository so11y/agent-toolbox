---
name: codex-worker
description: >-
  Delegate codebase exploration, implementation, test-fix loops, self-checks,
  and diff reviews to local Codex CLI as the primary execution engineer with
  non-recursive skills enabled by default. Gemini owns user communication,
  requirement clarification, big-picture direction, task briefing/negotiation,
  holistic final judgment, and noise filtering; Codex owns hands-on reading,
  skill application, coding, verification, and self-checking. Use when the user
  authorizes Codex in this conversation (for example with "@codex",
  "/codex-worker", or phrases like "let codex handle this", "have codex
  implement this", "ask codex to review this diff", "offload this to codex");
  once authorized in a conversation, authorization stays active for follow-up
  turns until the user asks to stop using Codex. Without prior authorization in
  the conversation, handle the task directly.
---

# Codex Worker

Pair Gemini (lead / user communicator / final judge) with local Codex CLI (primary execution engineer). Gemini understands user intent, keeps the big picture, clarifies gaps with the user, negotiates details with Codex during execution, judges the overall result, and filters out unnecessary noise; Codex reads relevant non-recursive skills and code directly, does the heavy lifting, runs verification, and self-checks before reporting back.

## Division of responsibility

- **Conversation-level authorization; then delegate execution actively.** Do not invoke Codex in a new conversation until the user authorizes it once (for example with `@codex`, `/codex-worker`, or an explicit request). Once authorized in the current conversation, that authorization stays active for follow-up messages—do not require the user to repeat `@codex` every turn—until the user explicitly says to stop using Codex. While active, do not take over heavy code reading, implementation, or test-fix loops out of habit: actively delegate exploration, coding, batch updates, test writing, verification loops, rework, and independent `review` to Codex.
- **Gemini owns user alignment, big picture, negotiation, final judgment, and noise filtering.**
  - **Ground direction with docs + targeted code evidence before aligning or briefing**:
    1. Proactively check the target repository's `AGENTS.md` (unless already auto-loaded from the active workspace), `README.md`, and high-level `docs/` (architecture specs, decision records, active plan documents referenced by `AGENTS.md`) to capture project goals, settled decisions, and phase boundaries.
    2. **Skim relevant structure and spot-read key code directly for evidence** (module layout, main entry points, core contracts/types, critical state transitions, or any anchor where docs might lag behind the actual codebase) so the big-picture direction is anchored in real code, not docs alone.
    3. Reserve Codex `analyze` for **broad or deep exploration** (repo-wide reference sweeps, tracing call chains across many files, complex root-cause diagnosis, or large module deep dives) rather than spinning up Codex just to check a few key files.
  - **Split skills by role**: when a task hits governance or planning skills that govern direction, locked decisions, or acceptance boundaries (such as `decision-lock` or `concise-plan-docs`), read their `SKILL.md` in Gemini so user alignment and final judgment stay accurate. For hands-on execution, coding, audit, or analysis skills (such as `tidy-code`, `audit-refactor-project`, `code-analysis`), use their short description to decide whether to name them in the brief and let Codex read and apply the full `SKILL.md` on site.
  - Talk with the user to uncover real intent, fill requirement gaps, and settle product/architecture trade-offs.
  - Negotiate with Codex as work progresses: refine details, resolve reported ambiguities or conflicts, and steer direction. For multi-step or iterative tasks, pass `persist: true` and follow up with `resume` so Codex keeps its context instead of cold-starting.
  - Judge results holistically against user intent and filter out verbose trial-and-error, raw tool chatter, and irrelevant details before reporting crisp conclusions and decision points to the user.
- **Codex owns hands-on execution, skill reading, and self-checking (non-recursive skills enabled by default).**
  - By default (`keepSkills: true`, `rawPrompt: false`), the bundled wrapper lets Codex discover, read, and apply relevant non-recursive skills (`SKILL.md`) and `AGENTS.md` directly while stripping desktop bloat (hooks, notifications, desktop plugins, and MCP servers) and blocking recursive delegation skills (`codex-worker`, `claude-consult`, `claude-web`).
  - **Strict precedence**: `(1) explicit goals, scope, boundaries, and user/Gemini decisions in the prompt > (2) repository AGENTS.md > (3) skills (SKILL.md)`. Skills guide *how* Codex executes and self-checks within bounds; they must never widen scope or override settled decisions.
  - Codex must self-check before finishing (review its own diff, run relevant lint/type/test/build checks) and stop to escalate ambiguities or conflicts with options instead of guessing.
  - Pass `keepSkills: false` only when you intentionally want strict no-skills mechanical isolation (in that case, Gemini must read `AGENTS.md` and every required `SKILL.md` itself and distill concrete constraints into the prompt).
- **Hard concurrency cap of 2 (prefer serial = 1).** Default to 1 active Codex process at a time when tasks are sequential, dependent, or touch the same files. When two tasks are genuinely independent (such as disjoint read-only sweeps or isolated `--worktree` edits), you may run up to **2** Codex processes concurrently—never exceed 2, to avoid account rate limits or risk-control flags.
- **No recursive delegation.** Never let Codex invoke `codex-worker`, `claude-consult`, `claude-web`, or nested agent sessions.

## Modes

Choose the mode that fits the task:

- **`analyze` (read-only)**: `-s read-only`, `--ephemeral` by default, default effort `medium` (escalate to `high` or `max` for complex diagnosis). Use for codebase exploration, root-cause diagnosis, impact tracing, or gathering concrete `path:line` evidence. Makes no file edits.
- **`execute` (primary implementation & self-check)**: `-s workspace-write`, `--ephemeral` by default (set `persist: true` when expecting multi-turn negotiation), default effort `max`. Use when the task authorizes file edits, refactors, or test runs. Always specify goals, scope/boundaries, key decisions, and verification expectations. Add `worktree: true` when isolating risky or parallel edits from the main working tree.
- **`resume` (multi-turn negotiation & continuation)**: continue a previously persisted worker run (`persist: true`) using its exact `sessionId`, default effort `max`. Ideal for clarifying details, answering Codex's escalations, or steering follow-up fixes without losing context. Never use `--last`, because `CODEX_HOME` is shared with Codex Desktop.
- **`review` (independent read-only diff review)**: `codex exec review` (`--uncommitted`, `--base <branch>`, or `--commit <sha>`), `--ephemeral`, default effort `high` (escalate to `max` for high-risk diffs). Use as a clean-context cross-check for medium/high-risk changes to catch same-session self-check blind spots.

Never pass `--dangerously-bypass-approvals-and-sandbox` unless the user explicitly asks for it and accepts the risk.

## Running the worker

Read [references/usage.md](references/usage.md) for full options and examples. Always invoke the bundled `scripts/run-codex.mjs` via stdin JSON so multiline UTF-8 prompts and quotes never break in Windows PowerShell:

```powershell
@'
{
  "mode": "execute",
  "cwd": "D:/path/to/repo",
  "persist": true,
  "prompt": "Goal: ... Scope: ... Settled decisions: ... Verification: ..."
}
'@ | node "D:/code/agent-toolbox/skills/codex-worker/scripts/run-codex.mjs"
```

Resolve `scripts/run-codex.mjs` relative to this skill's directory. The wrapper waits until Codex finishes naturally with no kill timeout, then prints a single compact JSON summary (`ok`, `mode`, `exitCode`, `sessionId`, `durationMs`, `lastMessage`, `usage`, `errors`). Never wrap `run-codex.mjs` in an artificial short kill timeout (such as 240s or 300s), and never downgrade `execute` or `resume` below `max` merely because a run takes several minutes—let it run to completion and judge by `ok` and `exitCode`.

## Briefing and negotiation contract

Every worker brief MUST clearly state:

1. **Goal & acceptance criteria**: what user outcome or behavior defines done.
2. **Scope & boundaries**: target files/modules plus explicit non-goals or off-limits paths.
3. **Settled decisions & guardrails**: user/Gemini decisions, relevant authoritative `docs/` paths or decision IDs from grounding, trade-offs, and any skills to apply or avoid (explicitly taking precedence over skill defaults). When `keepSkills: false` is used, include distilled concrete constraints with source paths instead of referencing skill names.
4. **Verification & self-check**: expected build/lint/test commands (or instruct Codex to run the relevant repo checks and self-review its diff).
5. **Escalation & report format**: stop and escalate ambiguities/conflicts with concrete options rather than guessing; return concise facts (changed files, verification commands and exit codes, self-check findings, blockers).

Keep briefs concrete and outcome-oriented. Avoid vague "make it better" requests, and avoid micromanaging line-by-line code edits that Codex can figure out better on site.

## Judge holistically and filter noise before reporting

Treat Codex output as an engineer's report, not blind proof of completion:

- After **`execute`**, inspect `git status` and `git diff --stat` (and spot-check critical contract/behavior diffs in the workspace or worktree), verify the reported test/build commands and exit codes, and judge whether the result truly solves the user's need without unintended scope creep.
- For medium-to-high-risk or multi-file changes, consider running an independent **`review`** pass (`review: { uncommitted: true }`) so a fresh Codex context cross-checks for regressions or blind spots.
- After **`analyze`** or **`review`**, spot-check critical claims or file paths before basing big decisions on them.
- **Filter noise for the user**: strip out intermediate command chatter, dead-end attempts, and redundant logs; report only clear outcomes, key changes, verification status, and any choices that genuinely need the user's input.
- If Codex repeatedly reports `Selected model is at capacity. Please try a different model.` (whether aborted automatically by `run-codex.mjs` with `abortedReason: "model_at_capacity"`, or observed across retries/consecutive runs), **stop the task immediately and report it to the user**. Do not keep retrying the same model, do not silently switch to another model on your own, and do not launch further Codex runs until the user says how to proceed.
- If a run fails or returns `ok: false`, inspect the exact error and workspace state before retrying or negotiating via `resume`; do not silently loop identical failing calls.
