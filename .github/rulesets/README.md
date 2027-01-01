# Repository rulesets

These files are the source of truth for the repository's rulesets. Apply a
change with:

```sh
gh api -X PUT repos/aron98/herdr-project-dashboard/rulesets/<id> --input <file>.json
```

| File | Protects | Rules |
|---|---|---|
| `main.json` | The default branch | No deletion, no force push, linear history, pull request required (squash merge only, conversations resolved, stale approvals dismissed), CI check `ci` must pass. No bypass. |
| `release-tags.json` | Tags `v*` | Can't be deleted, moved or force-updated. No bypass. |
| `release-tag-creation.json` | Tags `v*` | Only repository admins can create them. |

The required status check `ci` is the job in `.github/workflows/ci.yml`
(GitHub Actions, integration id 15368). It passes only when every other job
of that workflow did, so a new job belongs in its `needs` and its check.
Renaming it means updating `main.json` in the same pull request. The branch does not have to be up to date
with `main` before merging (`strict_required_status_checks_policy: false`), so
stacked pull requests don't need a rebase just to satisfy the check.

Find a ruleset's id with:

```sh
gh api repos/aron98/herdr-project-dashboard/rulesets --jq '.[] | "\(.id) \(.name)"'
```
