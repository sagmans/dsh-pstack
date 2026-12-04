# DeepSeek Harness (DSH) runtime mapping

Upstream pstack text above is kept verbatim from `cursor/plugins/pstack`. Apply
the mappings below when running in DeepSeek Harness (DSH). Never pass a field
or model slug rejected by the active DSH tool schema.

## Tool mapping

| Cursor term in upstream text | Native DSH equivalent |
| --- | --- |
| `Task` subagent tool | `subagent` for fresh delegates; `subagent_fork` only when parent history inheritance is explicitly needed. |
| Model slug enumeration on `Task` | `list_subagent_models` (`{}`, `{ provider }`, `{ provider, model }`). Pass explicit `provider`, `model`, and `reasoning_effort` to `subagent` only when allowed by the session policy. |
| `resume` on `Task` | `send_message` to an existing local child name from `list_agents`, or a fresh `subagent` carrying prior findings. |
| Subagent status, wait, cancel | `list_agents`, `wait_agent`, `interrupt_agent`. |
| `AskQuestion` | `ask_user_question` when available; plain text otherwise. |
| Todolist / `TodoWrite` | `todo_write` when available; otherwise track steps concisely in replies. |
| `Read`, `Edit`, `Write`, `Grep`, `Glob`, shell | `read`, `edit`, `write`, `apply_patch`, `grep`, `glob`, `bash` / `pwsh`, plus `job_list`, `job_output`, `job_kill` for background jobs. |
| `environment: "cloud"` / worktree isolation | `create_worktree` when available, or git worktree commands under workspace permissions; `working_directory` for cwd changes. |
| Invoking sibling pstack skills | Users type `/<name>`. Models call `skill({ name })` for model-invocable skills, or `read` sibling `SKILL.md`, `playbooks/`, and `references/` files via `<skill_resources>` base directory. |
| Workspace transcripts (`~/.cursor/projects/...`) | `session_search`, `session_trace`, `session_event_read`, `session_event_search`, `session_event_trace` when available. Never read `~/.cursor/` or unrelated workspaces. |

## Subagents, agents, and Teams

- `subagent_type: "poteto-agent"`: spawn `subagent` and direct the child to
  read the resolved local `poteto-mode/worker.md`, `agents/poteto-agent.md`,
  and `poteto-mode/SKILL.md` paths listed below. Do not replace the root preset.
- `subagent_type: "comment-sicko"`: spawn `subagent` and direct it to read the
  resolved local `agents/comment-sicko.md` path listed below.
- `subagent_type: "generalPurpose"` or `readonly: true`: spawn `subagent`. For
  read-only checks, state read-only scope in the brief and verify `git status`.
- `run_in_background: true`: omit; DSH `subagent` starts asynchronously and
  notifies the parent on completion.
- Raw Cursor model slugs (such as `claude-opus-5-5-xhigh-fast`) are not valid
  DSH routes. Use validated entries from the active DSH roles config below, or
  omit route fields to inherit the parent model (`inherit-parent`).
- Agent Teams coexistence: when Team mode (`team_task_*`) is enabled, Team
  peers keep native DSH Team limits and shared-workspace rules. Do not apply
  pstack per-role model overrides to Team peers; use ordinary `subagent` calls
  for per-task model selection.

## Paths and Cursor-only features

- Skill roots: `.dsh/skills/`, `.agents/skills/`, `~/.dsh/skills/`, and
  `~/.agents/skills/` replace `.cursor/skills/` and `~/.cursor/skills/`. User
  and project skills automatically take precedence over bundled pstack skills.
- Project instructions: use `AGENTS.md` instead of `.cursor/rules/*.mdc`.
  Model role choices live strictly in the user-local DSH roles JSON file.
- Upstream helper scripts (`scripts/watch-pr`, `scripts/worktree-audit.sh`,
  `scripts/log.sh`, `statechart/scripts`) are excluded by design (no automatic
  upstream execution or external runtime bootstrap). Use native DSH tools, `gh`
  CLI, and bundled `references/` templates instead.
- Cursor-only features (`cursor-team-kit` `/deslop`/`control-ui`/`control-cli`,
  Cursor Automations, Bugbot triggers, Cursor cloud dashboards): skip with one
  line `Skipped in DSH: <step>. <reason>.` and continue without blocking.
