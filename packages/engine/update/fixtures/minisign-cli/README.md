# Fixture signed by the real minisign CLI

**`TEST-ONLY.key` is a throwaway test key. It signs nothing but this fixture
and is not, and must never be, a pinned release key.** Its password is
`test-only-password`, as `minisign-cli.test.ts` says. The release key is
`A1D24FCCE303B245` ([docs/release-signing.md](../../../../../docs/release-signing.md)).

`minisign-cli.test.ts` checks that the engine's verifier accepts what the
real `minisign` writes, and refuses tampered copies, so the verifier and the
test signer in `minisign.test-helpers.ts` can't share a misreading of the
format.

Made on 2026-12-21 with **minisign 0.11** from Ubuntu 24.04's package (the
version the release workflow's `sign` job installs), in a container with no
tty, the password piped in on standard input as the workflow does:

```sh
sha256sum board-* > SHA256SUMS
printf '%s\n%s\n' test-only-password test-only-password |
  minisign -G -p TEST-ONLY.pub -s TEST-ONLY.key
printf '%s\n' test-only-password |
  minisign -S -s TEST-ONLY.key -m SHA256SUMS -x SHA256SUMS.minisig -t "herdr-board v0.13.0 2026-12-21T10:00:00Z"
```

`board-engine-linux-x64` and `board-linux-x64` are short text files named
like release assets, not binaries.
