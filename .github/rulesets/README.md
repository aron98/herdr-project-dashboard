# Repository rulesets

These files are the source of truth for the repository's rulesets. Apply a
change with:

```sh
gh api -X PUT repos/aron98/herdr-project-dashboard/rulesets/<id> --input <file>.json
```

| File | Protects | Rules |
|---|---|---|
| `main.json` | The default branch | No deletion, no force push, linear history, pull request required (squash merge only, conversations resolved, stale approvals dismissed). No bypass. |
| `release-tags.json` | Tags `v*` | Can't be deleted, moved or force-updated. No bypass. |
| `release-tag-creation.json` | Tags `v*` | Only repository admins can create them. |

A required CI status check is added to `main.json` once CI exists
(milestone M0 of the implementation plan).
