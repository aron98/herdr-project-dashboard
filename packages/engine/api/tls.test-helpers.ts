/**
 * A throwaway self-signed certificate for the HTTPS tests; no private key is
 * kept in the repository.
 *
 * The key is made here, not by `openssl req -newkey ec`: macOS's `openssl`
 * is LibreSSL, which writes an EC key with the curve's explicit parameters
 * instead of its name, and Bun (BoringSSL) refuses such a key with
 * `DECODE_ERROR`. `node:crypto` always names the curve (PKCS#8, P-256), so
 * `openssl` only signs the certificate, which every version does alike.
 */
import { generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Writes `cert.pem` and `key.pem` for 127.0.0.1 into `dir`. */
export async function selfSignedCertificate(dir: string): Promise<{ cert: string; key: string }> {
  const cert = join(dir, "cert.pem");
  const key = join(dir, "key.pem");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  await writeFile(key, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const openssl = Bun.spawnSync(
    [
      "openssl",
      "req",
      "-x509",
      "-new",
      "-key",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stderr: "pipe" },
  );
  if (openssl.exitCode !== 0) throw new Error(`openssl: ${openssl.stderr.toString()}`);
  return { cert, key };
}
