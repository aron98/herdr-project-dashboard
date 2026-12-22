# Release signing

Every release's `SHA256SUMS` is signed with
[minisign](https://jedisct1.github.io/minisign/) (Ed25519), and engines
check that signature with a public key compiled into them before they
install an update ([spec §4.6](spec.md#46-updating), D104). This page is the
maintainer's side: where the key lives, how the release workflow signs, how
to check a release by hand, and how to rotate the key.

## The key

| | |
|---|---|
| Key id | `A1D24FCCE303B245` |
| Algorithm | Ed25519, minisign's classic format (`Ed` key, prehashed `ED` signatures) |
| Public key | [`packages/engine/update/keys/A1D24FCCE303B245.pub`](../packages/engine/update/keys/A1D24FCCE303B245.pub) |
| Private key | The secret `MINISIGN_SECRET_KEY` of the GitHub environment `release` (only `v*` tags may use it), its password in `MINISIGN_PASSWORD`, and an offline backup |

The engine accepts only Ed25519 keys and prehashed signatures. minisign 2
makes post-quantum (SLH-DSA) keys by default; the first key, `45EAA5FCA70FCB51`,
was one and is retired, never pinned. A new key must be made as a classic
Ed25519 key (with minisign 0.11 or 0.12, `minisign -G`).

The current key was made with minisign 2 as an Ed25519 key, so nothing in
the repository yet shows that the workflow's minisign 0.11 reads its file.
Check that once before the first tag ([below](#before-the-first-tag)).

[`packages/engine/update/keys.ts`](../packages/engine/update/keys.ts) imports
each file in `keys/` as text, so `bun build --compile` embeds the keys in the
binaries of any command that imports it (the engine's update check and
`board mods install`); nothing a
release, a server or the config says can add a key.

The tests check the verifier against a fixture the real minisign 0.11
signed, with a throwaway key made for it
([`packages/engine/update/fixtures/minisign-cli/`](../packages/engine/update/fixtures/minisign-cli/README.md)).
That key is never pinned.

## How a release is signed

The [release workflow](../.github/workflows/release.yml) runs three jobs on
a `v*` tag:

1. **build**: lint, typecheck, test, build the binaries, smoke-test them and
   write `SHA256SUMS`. It has no secret.
2. **sign**: in the `release` environment. It downloads only `SHA256SUMS`,
   installs minisign from Ubuntu 24.04, writes the key to a temporary file
   outside the uploaded folder (removed when the step ends), and runs

   ```sh
   minisign -S -s "$key" -m SHA256SUMS -x SHA256SUMS.minisig -t "herdr-board $GITHUB_REF_NAME $date"
   ```

   with the password on standard input and `$date` the UTC time as
   `2026-12-01T07:00:00Z`. It checks out no code and runs nothing from the
   repository.
3. **publish**: runs `bun run verify-release dist --tag "$GITHUB_REF_NAME" --all`
   with the keys committed at the tag, and only when that passes attaches
   the binaries, `SHA256SUMS` and `SHA256SUMS*.minisig` to the release.

Step 3 is also the check that minisign wrote the classic Ed25519 format the
engine reads: a signature in any other format fails the release before it is
published.

## Before the first tag

The `sign` job first runs at a tag, and the `release` environment gives its
secrets only to `v*` tags, so a mistake there shows only when the first
release fails at `sign` (nothing is published). Check once by hand, from a
checkout of the repository's root, that minisign 0.11 signs with the key
file exactly as it is stored in `MINISIGN_SECRET_KEY`, with the password
piped in and no tty, as the job does. It needs Docker, for Ubuntu 24.04's
minisign:

```sh
dir="$(mktemp -d)"
# The text stored in MINISIGN_SECRET_KEY, from the offline backup. If it is
# only the base64 line, put "untrusted comment: minisign encrypted secret key"
# on a line before it, as the job does.
install -m 600 /path/to/backup/minisign.key "$dir/key"
printf 'signing check, not a release\n' > "$dir/board-signing-check"
(cd "$dir" && sha256sum board-signing-check > SHA256SUMS)
read -rs -p 'Key password: ' pw; echo
printf '%s\n' "$pw" | docker run --rm -i -v "$dir:/w" -w /w ubuntu:24.04 sh -c '
  apt-get update -qq </dev/null >/dev/null &&
  apt-get install -y -qq --no-install-recommends minisign </dev/null >/dev/null &&
  minisign -v &&
  minisign -S -s key -m SHA256SUMS -x SHA256SUMS.minisig -t "herdr-board v0.0.0 2026-01-01T00:00:00Z" &&
  rm key && chmod -R a+rwX .'
unset pw
bun run verify-release "$dir" --tag v0.0.0 --all
rm -rf "$dir"
```

`docker run` gets no `-t`, so minisign reads the password from standard
input, as on the runner. It must print `minisign 0.11`, sign without
asking for anything, and `verify-release` must pass with the pinned key. If
minisign can't read the key, make a new key with minisign 0.11 or 0.12 and
pin it before the first release (nothing has been signed with the old one).

There is no `workflow_dispatch` dry run of the `sign` job: a run started by
hand would have to come from a `v*` tag to get the secret, and widening the
environment to a branch would hand the key to more than releases.

## Checking a release by hand

Download the binaries you want, `SHA256SUMS` and `SHA256SUMS.minisig` into a
folder, then from a checkout of the repository's root:

```sh
bun run verify-release ~/Downloads/herdr-board --tag v0.13.0
```

It verifies the signature with the keys the checkout pins, that the trusted
comment names that tag, and the SHA-256 of every listed asset in the folder,
and says which listed assets it didn't find. `--all` refuses a folder that
lacks one. It exits 0 only when everything checked holds.

With minisign itself:

```sh
minisign -Vm SHA256SUMS -P RWRFsgPjzE/SoXp0LBm8I4w7ptwrfk0wqe/mHEyakItY54pO0uk1Jjkd
sha256sum --check --ignore-missing SHA256SUMS
```

## Rotating the key

Engines in the field trust only the keys they were built with, so a new key
is introduced over three releases ([spec §4.6](spec.md#46-updating), plan §6):

1. **Pin the new key.** Make the new key pair (Ed25519, above), add its
   public key as `packages/engine/update/keys/<key id>.pub` and its import in
   `keys.ts` next to the old one, and release, still signed with the old key
   only. Engines that update to this release trust both keys.
2. **Sign with both.** Put the new key in `MINISIGN_SECRET_KEY` and
   `MINISIGN_PASSWORD`, the old one in two new secrets of the `release`
   environment, and add a second minisign command to the same step of the
   sign job that signs the same `SHA256SUMS` with the old key into
   `SHA256SUMS.<old key id>.minisig` (the publish job already uploads
   `SHA256SUMS*.minisig`). Its `-t` must be the same trusted comment,
   `"herdr-board $GITHUB_REF_NAME $date"` with the `$date` the first command
   used: don't call `date` again, or the two signatures name different
   release times and engines would judge the release's age (D110)
   differently depending on which file they verify. Engines from before step 1 verify that file; newer
   ones use `SHA256SUMS.minisig`. Keep signing with both for as long as old
   engines should keep updating by themselves.
3. **Retire the old key.** Remove its `.pub`, its import, its secrets and the
   second command, and release. Engines that never reached a release from
   step 1 can no longer verify and say to update by hand with
   `board engine install`.

A **leaked key** is retired at once: skip step 2, and say in the release
notes that engines older than this release must be updated by hand. Until
they are, an engine that still pins the leaked key accepts a release signed
with it.

A **lost key** signs nothing more: pin the new key and sign with it alone.
Engines that pin only the lost key refuse every later release, so each is
updated by hand once, as for a leaked key.
