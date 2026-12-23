# Fake release server

`release-server.ts` fakes the release files the engine's self-update and
`board mods install` read (spec §4.6), in process: a test passes its
`fetch` and its `source` (an `https://` URL that never reaches the
network) to the code under test. Tests never call the real GitHub
(AGENTS.md).

It serves what GitHub's releases serve, with no API and no token:

- `<source>/releases/latest/download/<asset>`: the latest release's file;
- `<source>/releases/download/v<version>/<asset>`: a release's file;
- 404 for a release or file it doesn't have, and `fail(n)` answers the next
  `n` requests with a 503, to test failed checks.

`release(version, assets, { key, date })` adds a release signed as the
release workflow signs it: `SHA256SUMS` of the assets and
`SHA256SUMS.minisig` by a test key (`makeTestKey()` in
`packages/engine/update/minisign.test-helpers.ts`), with the trusted
comment `herdr-board v<version> <date>`. A test then tampers with what it
serves (`replace`) to check what the engine refuses. Every request is
recorded in `requests`, with its headers, so a test can check that no
credential is sent.
