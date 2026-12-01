/**
 * HTTPS for the engine (§13.1): `tls_cert` and `tls_key` name a PEM
 * certificate (chain) and its private key, for example from `tailscale cert`.
 */
import { readFileSync } from "node:fs";

/** The paths from the config; empty strings mean "not set". */
export interface TlsPaths {
  cert?: string | undefined;
  key?: string | undefined;
}

/** What `Bun.serve` takes as `tls`. */
export interface TlsMaterial {
  cert: string;
  key: string;
}

export class TlsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TlsError";
  }
}

/**
 * Reads the certificate and key. Returns `undefined` when neither is set
 * (plain HTTP); throws a {@link TlsError} when only one is set, or a file
 * can't be read or isn't PEM.
 */
export function loadTls(paths: TlsPaths | undefined): TlsMaterial | undefined {
  const cert = paths?.cert || undefined;
  const key = paths?.key || undefined;
  if (cert === undefined && key === undefined) return undefined;
  if (cert === undefined || key === undefined) {
    throw new TlsError(
      `set tls_cert and tls_key together (only ${cert ? "tls_cert" : "tls_key"} is set)`,
    );
  }
  return { cert: readPem("tls_cert", cert), key: readPem("tls_key", key) };
}

function readPem(setting: string, path: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new TlsError(`${setting} ${path}: can't be read (${reason})`);
  }
  if (!text.includes("-----BEGIN ")) {
    throw new TlsError(`${setting} ${path}: not a PEM file`);
  }
  return text;
}
