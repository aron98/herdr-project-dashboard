/**
 * Test keys and signatures in minisign's classic format. The key pairs are
 * made fresh for each test run. Since this signer and the verifier follow
 * the same reading of the format, minisign-cli.test.ts also checks the
 * verifier against a fixture the real minisign CLI signed.
 */
import { generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { blake2b512, formatKeyId, type MinisignPublicKey, parsePublicKey } from "./minisign.ts";

export interface TestKey {
  keyId: string;
  /** The public key file, as `minisign -G` writes it. */
  publicKeyFile: string;
  publicKey: MinisignPublicKey;
  privateKey: KeyObject;
  idBytes: Uint8Array;
}

export function makeTestKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const idBytes = new Uint8Array(randomBytes(8));
  const keyId = formatKeyId(idBytes);
  const line = Buffer.concat([Buffer.from("Ed"), idBytes, raw]).toString("base64");
  const publicKeyFile = `untrusted comment: minisign public key ${keyId}\n${line}\n`;
  return { keyId, publicKeyFile, publicKey: parsePublicKey(publicKeyFile), privateKey, idBytes };
}

export interface SignOptions {
  /** `ED` (prehashed, the default) or another algorithm, to test refusals. */
  algorithm?: string;
  /** Signs with this key but names another key id. */
  idBytes?: Uint8Array;
}

/** A `.minisig` file for `message`, as `minisign -S -t <comment>` writes it. */
export function signMinisign(
  message: Uint8Array,
  key: TestKey,
  trustedComment: string,
  options: SignOptions = {},
): string {
  const algorithm = options.algorithm ?? "ED";
  const signed = algorithm === "ED" ? blake2b512(message) : message;
  const signature = sign(null, signed, key.privateKey);
  const sigLine = Buffer.concat([
    Buffer.from(algorithm),
    options.idBytes ?? key.idBytes,
    signature,
  ]).toString("base64");
  const global = sign(
    null,
    Buffer.concat([signature, Buffer.from(trustedComment)]),
    key.privateKey,
  ).toString("base64");
  return [
    "untrusted comment: signature from minisign secret key",
    sigLine,
    `trusted comment: ${trustedComment}`,
    global,
    "",
  ].join("\n");
}
