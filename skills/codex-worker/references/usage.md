# Codex Worker Usage

`scripts/run-codex.mjs` accepts one JSON object on `stdin` and writes one JSON summary object to `stdout`. It invokes the local `codex` CLI (`CODEX_BIN` overrides the executable name; on Windows, if `codex` is not on `PATH`, it falls back to Codex Desktop's bundled `app/resources/codex.exe`).

Run `node scripts/run-codex.mjs --protocol` from this skill for common access, progress and outcome rules. The wrapper resolves shared files from the repository through directory links.

## Stop and cancellation

On Windows, run `node install.mjs antigravity` from the repository root. This adds a named `Stop` hook to `~/.gemini/config/hooks.json` alongside existing groups. Reopen AGY if the new group is missing from `/hooks`.

- Start the dedicated Node CLI directly from AGY. It reads `ANTIGRAVITY_CONVERSATION_ID` from the command environment. Do not invent an ID, reuse a Codex session ID, or launch through a detached terminal. No extra CLI arguments are needed.
- The Windows installer also provisions Koffi 3.5.0 in `shared/worker` for both workers. After an upgrade, rerun the installer or repair only the dependency with `npm ci --prefix shared/worker --ignore-scripts --include=optional` from the toolbox root. The CLI never installs packages.
- Before starting Codex, the dedicated Node process uses Koffi to bind itself to a private kill-on-close Job Object. If AGY terminates the command directly, Windows reaps Codex and its descendants even without a hook or final JSON. Job setup failure prevents launch.
- When AGY emits `Stop` with `terminationReason: "USER_CANCELED"`, the hook flags all currently attached Codex workers of that conversation. Each polls its own slot every 200 ms and checks before launch and before accepting a result. A cooperative cancellation returns `abortedReason: "user_interrupt"` and exit code 1. A normal Stop detaches the current workers so a later cancellation does not affect them.
- The hook uses a conversation hash in the existing temporary slot file. AGY does not supply a distinct turn ID in Stop. The hook cannot target work started after that event or distinguish overlapping turns in a single conversation. A host that leaves the command running and sends no cancellation event provides no stop signal.
- Dry runs, protocol output, library calls and standalone shells without the AGY conversation variable do not join a job. Abrupt exits can leave a stale slot, reclaimed on the next invocation. Files already written remain on disk and submitted requests may still consume quota.

## Request fields

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `mode` | `"analyze" \| "execute" \| "review" \| "resume"` | `"analyze"` | Execution mode and sandbox policy. |
| `cwd` | string | `process.cwd()` | Repository or target working directory. |
| `prompt` | string | required (optional in `review`) | Concrete task instructions sent to Codex via stdin. |
| `effort` | `"low" \| "medium" \| "high" \| "xhigh" \| "ultra" \| "persistent" \| "max"` | `medium` (`analyze`), `high` (`review`), `max` (`execute`/`resume`) | Overrides `model_reasoning_effort` for this call. |
| `model` | string | config default | Optional explicit model override (`-m`). |
| `persist` | boolean | `false` (`true` for `resume`) | When `false`, passes `--ephemeral` so one-off runs do not clutter Codex Desktop session history. Set `true` for complex tasks that may need multi-turn negotiation via `resume`. |
| `sessionId` | string | required in `resume` | Exact `sessionId` returned from an earlier `persist: true` call. Implicit session selection is rejected. |
| `worktree` | boolean | `false` | Runs Codex in a new managed Git worktree (`--worktree`). Useful for parallel edits (keep concurrency <= 2). |
| `addDir` | string[] | `[]` | Extra writable directories for `execute` (`--add-dir`). |
| `review` | `{ uncommitted?, base?, commit?, title? }` | `{ uncommitted: true }` | Diff target for `review` mode. Supply at most one of `uncommitted`, `base`, or `commit`. |
| `outputSchema` | string | omitted | Optional JSON Schema file path (`--output-schema`). |
| `capacityThreshold` | integer >= 1 | `2` | Aborts the Codex process immediately once `Selected model is at capacity` error events reach this count, returning `abortedReason: "model_at_capacity"`. |
| `rawPrompt` | boolean | `false` | Opt-in to skip injecting the default worker preamble into `stdin` and `developer_instructions`. |
| `keepSkills` | boolean | `true` | Enabled by default so Codex can discover, read, and apply non-recursive skills (`SKILL.md`) while recursive delegation skills (`codex-worker`, `codex-gemini-workflow`, `claude-consult`, `claude-web`) stay blocked. Pass `false` for strict no-skills mechanical isolation. |
| `keepPlugins` | boolean | `false` | Keep desktop plugins from `config.toml` enabled. |
| `keepMcp` | boolean | `false` | Keep MCP servers from `config.toml` enabled. |
| `readOnly` | boolean | inherited or `true` | Only applies to `resume`. Set `false` for authorized edits when needed. |
| `progress` | boolean | `false` | Emit activity summaries to stderr every minute. |
| `dryRun` | boolean | `false` | Return the resolved command and arguments without spawning Codex. |

## Isolation defaults

By default, every invocation inherits auth, model provider, trusted projects, and host `developer_instructions` from `$CODEX_HOME/config.toml`, allows non-recursive skill reading, and strips desktop bloat:

- `--disable hooks` so Codex Desktop `Interrupt`/`SessionEnd` hooks do not fire.
- By default (`keepSkills: true`), passes `-c skills.config=[{name="codex-worker",enabled=false},{name="codex-gemini-workflow",enabled=false},{name="claude-consult",enabled=false},{name="claude-web",enabled=false}]` so Codex can read and apply relevant non-recursive skills directly while recursive delegation remains blocked. When `keepSkills: false` is explicitly passed, switches to strict no-skills isolation (`--enable skip_host_skill_discovery`, `-c skills.include_instructions=false`, `-c suppress_unstable_features_warning=true`).
- By default (`rawPrompt: false`), appends the worker preamble (precedence rules, scope boundaries, self-check requirement, and ambiguity escalation) to `-c developer_instructions=...` (preserving any existing host `developer_instructions` from `config.toml`) and prepends it to every `stdin` prompt, covering `analyze`, `execute`, `review`, and `resume`.
- `-c notify=[]` so desktop turn-ended notifications do not fire.
- Auto-disables `[plugins.*]` and `[mcp_servers.*]` entries found in `$CODEX_HOME/config.toml` via `-c ...enabled=false` unless explicitly kept.

## Examples

### 1. Read-only analysis (`analyze`)

```powershell
@'
{
  "mode": "analyze",
  "cwd": "D:/code/my-app",
  "effort": "medium",
  "prompt": "Read src/sync/ and list every place where network retries happen, with file paths, line numbers, and stop conditions."
}
'@ | node "D:/code/agent-toolbox/skills/codex-worker/scripts/run-codex.mjs"
```

### 2. Bounded edit and test run (`execute`)

```powershell
@'
{
  "mode": "execute",
  "cwd": "D:/code/my-app",
  "progress": true,
  "prompt": "In src/parser.ts only, replace the manual query-string loop with URLSearchParams while preserving duplicate keys. Do not edit other source files. Run `npm test` and report the exact command and exit code."
}
'@ | node "D:/code/agent-toolbox/skills/codex-worker/scripts/run-codex.mjs"
```

### 3. Independent diff review (`review`)

```powershell
@'
{
  "mode": "review",
  "cwd": "D:/code/my-app",
  "review": { "uncommitted": true },
  "prompt": "Check for regressions, missing error propagation, or unintended API changes. Skip style nits."
}
'@ | node "D:/code/agent-toolbox/skills/codex-worker/scripts/run-codex.mjs"
```

### 4. Multi-turn follow-up (`persist` + `resume`)

First call with `"persist": true` and capture `sessionId` from the JSON response. Then send the follow-up:

```powershell
@'
{
  "mode": "resume",
  "cwd": "D:/code/my-app",
  "sessionId": "<exact-session-id-from-step-1>",
  "readOnly": false,
  "prompt": "Now update tests/parser.test.ts to cover empty values and rerun `npm test`."
}
'@ | node "D:/code/agent-toolbox/skills/codex-worker/scripts/run-codex.mjs"
```

## Response shape

```json
{
  "ok": true,
  "outcome": "completed",
  "readOnly": true,
  "mode": "analyze",
  "effort": "medium",
  "exitCode": 0,
  "sessionId": "01a2...",
  "persisted": false,
  "durationMs": 12450,
  "lastMessage": "...",
  "usage": {
    "input_tokens": 9200,
    "cached_input_tokens": 0,
    "output_tokens": 180
  }
}
```
