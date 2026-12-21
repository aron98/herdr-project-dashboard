/**
 * The release keys this build trusts (spec §4.6 Trust, plan §6). Each is a
 * minisign public key file in `keys/`, named by its key id and imported as
 * text, so it is compiled into the binary; nothing a release, a server or
 * the config says can add or replace one.
 *
 * Rotating (docs/release-signing.md): add the new key's file and its import
 * here next to the old one; a release that retires a key removes both.
 */
import keyA1D24FCCE303B245 from "./keys/A1D24FCCE303B245.pub" with { type: "text" };
import { type MinisignPublicKey, parsePublicKey } from "./minisign.ts";

/** The pinned keys' files, by key id. */
export const PINNED_KEY_FILES: Readonly<Record<string, string>> = {
  A1D24FCCE303B245: keyA1D24FCCE303B245,
};

/** The pinned release keys. */
export const PINNED_KEYS: readonly MinisignPublicKey[] = Object.values(PINNED_KEY_FILES).map(
  (text) => parsePublicKey(text),
);
