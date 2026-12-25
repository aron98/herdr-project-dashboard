# Fake Bitbucket

`bitbucket.ts` fakes the parts of Bitbucket Data Center's REST API that the
board's Bitbucket adapter uses (spec §8.6), for one repository. It is an
HTTP server on `127.0.0.1`, not a `fetch`: the engine calls Bitbucket with
`curl` on a node, and tests run that very command (their fake runtime's
`exec` runs it on this machine). Tests never call a real Bitbucket.

It checks what Bitbucket checks: the token (401), the JSON content type of a
write, the version a write names (409, `PullRequestOutOfDateException`), one
open pull request per branch and target (409), a pull request's state, a
comment's place in the diff (400), and the merge checks and strategy of a
merge (409).

- `pulls`, `requests`, `writes()`: what is there, and what was asked;
- `end(id, "MERGED" | "DECLINED")`: someone merges or declines by hand;
- `vetoes`, `conflicted`, `outcome`: what the merge test answers;
- `builds`, `minimumBuilds`, `conditions`: build statuses by commit, and
  which of them the repository requires;
- `drafts = false`: a version before draft pull requests;
- `pageSize`: shorter pages, to test paging;
- `intercept`: answers a request instead of the fake (a login page, a 5xx).

A lost answer is tested one level up: the test's `exec` runs the command and
then fails as if the node had gone away, so the request has arrived.

The endpoints and fields are those of Atlassian's OpenAPI documents for 8.9,
8.19 and 9.6.
