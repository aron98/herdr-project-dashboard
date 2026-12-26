# Fake GitHub

`github.ts` fakes the parts of GitHub's REST API the board's GitHub App
uses (spec §8.6), in process: a test passes its `fetch` and `url` to the
engine (`GitHubApp`, `GitHubAppService`, `startEngine({ github })`).
Tests never call the real GitHub (AGENTS.md).

It checks what GitHub checks:

- **the App's JWT:** RS256, signed with the App's key (`appKeyPair()` makes
  one, PKCS#1 PEM as GitHub gives it), its `iss`, `iat` and `exp`;
- **installations:** `install({ id, account, permissions, repositories? })`;
  `GET /repos/:owner/:repo/installation` finds one, else 404;
- **tokens:** `POST /app/installations/:id/access_tokens` refuses
  permissions the installation lacks (422, as GitHub does) and limits a
  token to the repositories asked for; `DELETE /installation/token`
  revokes one. A token works until it expires (an hour on the fake's
  clock) or is revoked, only on its installation's repositories, and only
  with the permission a call needs;
- **repositories:** `repo("owner/name", { default_branch, allow_auto_merge,
  rules, protectedBranches, protection })` for `GET /repos/:owner/:repo`,
  its branch rules, branches and branch protection (403 for a protected
  branch whose protection isn't given, as to an App without
  Administration).

It records every request (`requests`, with `jwt`, `token:<token>` or
`none`) and every token it issued (`tokens`, `liveTokens()`).

For the pull request lifecycle (spec §8.5) it keeps pull requests with
their reviews, comments, auto-merge and merges, and answers the engine's
GraphQL operations (the poll, ready, auto-merge). For rework from the
forge, `setCheckRuns(repo, number, checks)` gives a pull request its
checks one by one (required or not, a check run or a commit status, a
GitHub Actions job whose log `jobLogs` holds, read with `actions: read`),
and `setMergeable(repo, number, "CONFLICTING")` a conflict with its base.
A branch in the repository's `strict` list asks for up-to-date pull
requests: one without its base's head is `BEHIND` until "update branch"
(`PUT …/pulls/:n/update-branch`) merges the base into it, at once or, with
`holdUpdates`, when the test calls `landUpdates()`. The test's `contains`,
`parentsOf` and `mergeBase` do the git part. With `headOf`,
`GET …/branches/:branch` gives the branch's head commit and its parents, and
404 for a branch that doesn't exist.

For the issue sync (spec §14), `issues.ts` adds:

- **issues:** `issue("owner/name", { title, body, author, labels, issue_type,
  state, parent, blocked_by, edits })` seeds one, labels each set by the
  author unless given as `{ label: actor }`. `GET`, `POST` and `PATCH` of
  `/repos/:owner/:repo/issues[/:n]` (paged with a `Link` header), sub-issues
  and blockers need the Issues permission; what the App writes is by
  `board-app[bot]`, with the label and type events and body edits GitHub
  records. Labels are also added (`POST …/labels`) and taken off
  (`DELETE …/labels/:name`, 404 for one that isn't on it) one by one. Its
  times have whole seconds and every answer a `Date`, as on GitHub; a
  second parent, a blocker that is there already, or taking off one that
  isn't is refused;
- **repositories:** `private`, the owner's kind (`ownerType`) and an
  organization's `issueTypes`;
- **GraphQL:** `POST /graphql` answers the issue adapter's operations by
  name (issue types, issue details with who set what, the newest issues and
  comments, organizations' projects and their `Status` field), with errors in `errors` as GitHub
  does; `issues.project(org, number, field, options)` makes a project.
- **what people do on GitHub:** `issues.edit(repo, number, login, { … })`
  changes an issue as `login` with the timeline events and body edits GitHub
  records (title, body, labels, type, state, parent, blockers);
  `issues.comment` and `issues.editComment` write comments;
  `issues.setItem(project, issue, field, option, login)` moves a project
  item; `issues.remove(repo, number, to?)` deletes an issue or transfers it.
- **Conditional requests:** every `GET` has an `ETag`, and `If-None-Match`
  answers 304 when nothing changed (`notModified` counts them).
