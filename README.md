# @sagmans/dsh-pstack

Native DeepSeek Harness (DSH) bundled skill provider for
[pstack](https://github.com/cursor/plugins/tree/main/pstack) (MIT licensed,
authored by Lauren Tan).

This package keeps the official upstream pstack Markdown and TSV resources
immutable under `upstream/`, verifies every imported file against SHA-256
checksums in `upstream.lock.json`, and registers an effect-owned
`@deepseek-ai/dsh-skill` provider at `BUNDLED_SKILL_RANK` (`600`) that adds an
explicit DSH runtime mapping and validated user-local role configuration at
load time.

## Compatibility

| Field | Declared value |
| --- | --- |
| `engines.node` | `>=24.21.0` |
| `engines.dsh` | `>=0.2.2-rc.1 <0.3.0-0 \|\| >=0.3.0-rc.1 <0.4.0-0` |
| `dsh.compatibility.dsh` | `>=0.2.2-rc.1 <0.3.0-0 \|\| >=0.3.0-rc.1 <0.4.0-0` |
| Verified DSH releases | `0.2.2-rc.5`, `0.3.0-rc.2`, `0.3.0-rc.4` |
| `@deepseek-ai/cordis` peer | `>=4.0.5 <4.3.0-0` |
| `dsh-skill` peer | `>=0.2.2-rc.1 <0.3.0-0 \|\| >=0.3.0-rc.1 <0.4.0-0` |

## Upstream sync scope

- Source: [cursor/plugins/pstack](https://github.com/cursor/plugins/tree/main/pstack)
- Pinned release: `v0.15.51` (`aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb`)
- Imported: `LICENSE`, `README.md`, Markdown and TSV resources under
  `skills/`, `agents/`, and `docs/guide/` (60 skills, 107 files total).
- Excluded: images, `.git`, env files, dormant Cursor automations, generated
  third-party harness adapters, and upstream executable scripts (no automatic
  upstream execution or external runtime bootstrap).

See [NOTICE.md](NOTICE.md) and [upstream/LICENSE](upstream/LICENSE) for full
attribution.

## Profile usage

Link or add `@sagmans/dsh-pstack` in a DSH profile so its `cordis.patch.yml`
mounts the `sagmans-pstack` bundled skill provider on `ctx.skills`.

- **User-invocable skills**: type `/poteto-mode`, `/poteto-help`, `/arena`,
  `/swarm`, `/interrogate`, `/no-prose`, `/no-comments`, or any other pstack
  skill name in chat.
- **Model-invocable skills**: `/setup-pstack` is both user-invocable and
  model-invocable; the remaining 59 skills preserve upstream
  `disable-model-invocation: true` so they load only on explicit `/name`
  invocation or when read from relative `resourceBase` paths.
- **Precedence**: bundled skills register at `BUNDLED_SKILL_RANK` (`600`).
  Project skills (`.dsh/skills/`, `.agents/skills/`), custom roots, runtime
  skills, and user skills (`~/.dsh/skills/`, `~/.agents/skills/`) always win
  name conflicts.
- **Team coexistence**: Agent Teams (`team_task_*`) keep native DSH Team
  limits. Use ordinary `subagent` calls when per-task model selection is
  needed rather than overriding Team peers.

## User-local role configuration (`/setup-pstack`)

Run `/setup-pstack` to discover authorized DSH routes via
`list_subagent_models` and write a validated JSON file at
`~/.dsh/pstack/roles.json` (or `$DSH_HOME/pstack/roles.json` when `DSH_HOME`
is set):

```json
{
  "schemaVersion": 1,
  "budget": "large",
  "roles": {
    "feature, refactoring": "inherit-parent",
    "bug-fix": {
      "provider": "deepseek",
      "model": "deepseek-reasoner",
      "reasoningEffort": "high"
    },
    "swarm workers": "inherit-parent",
    "arena runners": ["inherit-parent"]
  }
}
```

- Accepted budgets: `large`, `medium`, `small`.
- Single-route roles: `feature, refactoring`, `bug-fix`, `perf-issue`,
  `hillclimb`, `judgment and prose`, `swarm workers`.
- Panel roles (non-empty arrays): `arena runners`, `arena cross-judge pool`,
  `interrogate reviewers`.
- Invalid, malformed, or oversized role files fail closed with a logged
  warning and fall back safely to `inherit-parent` without breaking skill
  loading.

## Development and checks

Run `scripts/setup-hooks` once after cloning to activate the repository Git
hooks (`core.hooksPath=.githooks`). Never bypass hooks with `--no-verify`.

Required local tools (floors in `mise.toml` and `package.json`):

- Stack tools: `node`, `pnpm`, `shellcheck`, `shfmt`
- Generic hook scanners: `gitleaks`, `markdownlint-cli2`, `osv-scanner`,
  `semgrep`, `lizard` (plus `actionlint` and `zizmor` when workflow files
  change)

Commands:

```sh
scripts/setup-hooks
pnpm install --frozen-lockfile
pnpm run check
```

`pnpm run check` verifies tool floors, Biome lint/format, shell lint/format,
TypeScript typecheck and build, upstream SHA-256 integrity, public privacy
rules, harness compatibility matrix, and real DSH runtime smoke scenarios.
