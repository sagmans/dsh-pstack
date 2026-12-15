# AGENTS.md

Repository guidance for `@sagmans/dsh-pstack`.

## Architecture invariants

- **Immutable upstream mirror**: `upstream/` is a verbatim subset of pinned
  official `cursor/plugins/pstack` (`upstream.lock.json`). Never hand-edit
  files under `upstream/`; update only through a deliberate upstream sync that
  regenerates every SHA-256 hash in `upstream.lock.json`.
- **Explicit DSH adaptation**: runtime DSH tool mappings and `/setup-pstack`
  instructions live strictly under `adapter/` and are composed in memory at
  skill load time by `src/adapter.ts`.
- **Native DSH seams only**: register the bundled skill provider through
  `ctx.skills.registerProvider` at `BUNDLED_SKILL_RANK` (`600`) with
  effect-owned disposal. Preserve relative `resourceBase` paths, native
  `/name` invocation, upstream `disable-model-invocation` policies, and native
  Agent Teams limits. User and project skills must always win name conflicts.
- **Zero runtime dependencies**: keep `dependencies` absent from
  `package.json`. Validate all external data (frontmatter, config paths,
  user-local `roles.json`) fail-closed at boundaries.
- **No private state or attribution**: keep `.local/` git-ignored and
  untracked. Never import Cursor user configs, transcripts, personal paths,
  private tracker keys, secrets, or agent/tool attribution into tracked files
  or commits.

## Compatibility contract

- Maintain a bounded semver range with a `-0` upper ceiling per line
  (`>=0.2.2-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`) identically across
  `engines.dsh`, `dsh.compatibility.dsh`, and every `@deepseek-ai/dsh*` peer
  dependency.
- Never pin a single runtime version in `engines.dsh` or peers, and never
  target alpha channels.
- Compile `devDependencies` against one verified DSH release listed in
  `dsh.compatibility.dshReleases`, using only the targeted DSH packages needed
  so `pnpm audit` and `osv-scanner` stay clean with zero vulnerability waivers;
  any temporary release-age exemption for a newly published verified release
  must list exact locked versions with its removal timestamp in
  `pnpm-workspace.yaml`.
- `node tools/harness-matrix.mjs` enforces this matrix offline; `pre-push`
  additionally runs `--check-registry`.

## Checks and Git hooks

All validation runs locally through `.githooks/`. No hosted PR checks exist.

1. Run `scripts/setup-hooks` once per clone (`core.hooksPath=.githooks`).
2. Never edit shared `.githooks/` template files; repo-specific gates belong
   under `.githooks/<hook>.d/` and `scripts/stack-checks.sh`.
3. Never bypass hooks with `--no-verify`.
4. Tool floors live in `mise.toml` (`node`, `shellcheck`, `shfmt`) and
   `package.json` (`packageManager` for `pnpm`). Generic hooks also require
   `gitleaks`, `markdownlint-cli2`, `osv-scanner`, `semgrep`, and `lizard`.

Key commands:

```sh
pnpm run check          # full local verification pipeline
pnpm run format         # apply Biome formatting fixes
pnpm run smoke          # real DSH Cordis skill/tool/Team smoke scenarios
pnpm run integrity      # verify upstream/ SHA-256 inventory and frontmatter
pnpm run privacy        # scan tree for private paths, emails, and secrets
pnpm run harness-matrix # verify bounded DSH compatibility matrix
```

## Delivery

- Trunk-based development on `main` with signed DCO commits
  (`git commit -s -S`) following `.githooks/GIT_CONVENTION.md`.
- Do not publish to npm or create release tags without explicit maintainer
  approval.
