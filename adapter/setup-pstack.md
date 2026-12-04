# DeepSeek Harness (DSH) setup instructions

When running `/setup-pstack` in DSH, follow the upstream workflow with these
DSH-native replacements:

1. **Discover models natively.** Call `list_subagent_models({})` for authorized
   providers, `list_subagent_models({ provider })` for models, and
   `list_subagent_models({ provider, model })` for supported reasoning efforts.
   Never write an unverified route or a raw Cursor slug.
2. **Use `ask_user_question` for budget and role choices.** Offer `large`,
   `medium`, and `small` budgets plus `"inherit-parent"` or verified
   `{ provider, model, reasoningEffort? }` routes per role.
3. **Write validated JSON to the user-local DSH roles path.** Use the existing
   permission-controlled `write` tool to write the exact path shown under
   `Resolved DSH paths -> Roles config` below (default `~/.dsh/pstack/roles.json`,
   respecting `DSH_HOME`). Never write `~/.cursor/rules/pstack-models.mdc`,
   `AGENTS.md`, or `CLAUDE.md`.
4. **Follow the strict JSON schema (schemaVersion 1):**

```json
{
  "schemaVersion": 1,
  "budget": "large",
  "roles": {
    "feature, refactoring": "inherit-parent",
    "bug-fix": { "provider": "<provider>", "model": "<model>", "reasoningEffort": "<effort>" },
    "perf-issue": "inherit-parent",
    "hillclimb": "inherit-parent",
    "judgment and prose": "inherit-parent",
    "swarm workers": "inherit-parent",
    "arena runners": ["inherit-parent"],
    "arena cross-judge pool": [{ "provider": "<provider>", "model": "<model>" }],
    "interrogate reviewers": ["inherit-parent"]
  }
}
```

- Single-route roles accept `"inherit-parent"` or
  `{ "provider": string, "model": string, "reasoningEffort"?: string }`.
- Panel roles (`arena runners`, `arena cross-judge pool`,
  `interrogate reviewers`) accept a non-empty array of those entries.
- Omit any role to let it fall back to `"inherit-parent"`.
- The bundled pstack provider reads and validates this JSON automatically on
  each subsequent skill load; malformed files are rejected safely with a
  diagnostic notice.
