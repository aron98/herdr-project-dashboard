/**
 * Bind rules (§13.1). The engine binds to `127.0.0.1:7317` by default. Other
 * addresses are allowed if they are loopback, private (RFC 1918, CGNAT
 * `100.64.0.0/10` as used by Tailscale, IPv6 unique local `fc00::/7`) or
 * link-local; anything else only with `allow_public_bind`. On a non-loopback
 * address traffic must be encrypted: HTTPS (`tls_cert`/`tls_key`), or a
 * Tailscale address, whose traffic WireGuard encrypts.
 */
import { isIP } from "node:net";

export interface BindAddress {
  /** The host as `Bun.serve` takes it: an IP literal (IPv6 without brackets) or `localhost`. */
  hostname: string;
  /** 0 picks a free port (tests). */
  port: number;
}

/**
 * What kind of address a host is. `tailscale` is CGNAT `100.64.0.0/10`;
 * `public` includes the unspecified addresses (`0.0.0.0`, `::`), which listen
 * on every interface.
 */
export type AddressScope = "loopback" | "tailscale" | "private" | "link-local" | "public";

export interface BindOptions {
  /** `allow_public_bind` (§13.1): accept a public address. */
  allowPublicBind?: boolean;
  /** Whether the engine serves HTTPS (`tls_cert` and `tls_key` are set). */
  tls?: boolean;
}

export interface ResolvedBind extends BindAddress {
  scope: AddressScope;
}

export class BindError extends Error {
  constructor(
    readonly bind: string,
    message: string,
  ) {
    super(`bind ${bind}: ${message}`);
    this.name = "BindError";
  }
}

/** Parses `host:port`, with IPv6 hosts in brackets (`[::1]:7317`). */
export function parseBind(bind: string): BindAddress {
  const match = /^(?:\[([^\]]+)\]|([^:\s[\]]+)):([0-9]{1,5})$/.exec(bind);
  if (!match) throw new BindError(bind, "must be host:port, with IPv6 hosts in brackets");
  const hostname = (match[1] ?? match[2]) as string;
  const port = Number(match[3]);
  if (port > 65535) throw new BindError(bind, "the port must be between 0 and 65535");
  if (match[1] !== undefined && isIP(hostname) !== 6) {
    throw new BindError(bind, "brackets hold an IPv6 address");
  }
  return { hostname, port };
}

/**
 * The scope of a host: an IP literal or `localhost`. Other host names are
 * `undefined`: what they resolve to can change, so they can't be judged.
 */
export function addressScope(hostname: string): AddressScope | undefined {
  const host = hostname.toLowerCase();
  if (host === "localhost") return "loopback";
  const version = isIP(host);
  if (version === 4) return ipv4Scope(ipv4Octets(host));
  if (version !== 6) return undefined;
  const groups = expandIpv6(host);
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (mapped) {
    const [high = 0, low = 0] = groups.slice(6);
    return ipv4Scope([high >> 8, high & 0xff, low >> 8, low & 0xff]);
  }
  const first = groups[0] ?? 0;
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return "loopback";
  if ((first & 0xffc0) === 0xfe80) return "link-local";
  if ((first & 0xfe00) === 0xfc00) return "private";
  return "public";
}

/** Whether a host is a loopback address: `127.0.0.0/8`, `::1`, its IPv4-mapped form, or `localhost`. */
export function isLoopback(hostname: string): boolean {
  return addressScope(hostname) === "loopback";
}

/**
 * Checks a `bind` value from the config against the bind and encryption
 * rules (§13.1) and returns where to listen. Throws a {@link BindError} for an
 * address the engine may not use with these options.
 */
export function resolveBind(bind: string, options: BindOptions = {}): ResolvedBind {
  const address = parseBind(bind);
  const scope = addressScope(address.hostname);
  if (scope === undefined) {
    throw new BindError(bind, "the host must be an IP address or localhost");
  }
  if (scope === "public" && !options.allowPublicBind) {
    throw new BindError(
      bind,
      "only loopback, private (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, " +
        "fc00::/7) and link-local addresses are allowed; set allow_public_bind = true to " +
        "bind to a public address",
    );
  }
  if (!options.tls && scope !== "loopback" && scope !== "tailscale") {
    throw new BindError(
      bind,
      "plain HTTP is allowed only on loopback and Tailscale (100.64.0.0/10) addresses; " +
        "set tls_cert and tls_key to serve HTTPS, or reach the engine through an SSH tunnel",
    );
  }
  return { ...address, scope };
}

function ipv4Octets(host: string): [number, number, number, number] {
  return host.split(".").map(Number) as [number, number, number, number];
}

function ipv4Scope([a, b]: readonly number[]): AddressScope {
  if (a === 127) return "loopback";
  if (a === 100 && b !== undefined && b >= 64 && b <= 127) return "tailscale";
  if (a === 10) return "private";
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 169 && b === 254) return "link-local";
  return "public";
}

/** The eight 16-bit groups of a valid IPv6 address (`isIP` already accepted it). */
function expandIpv6(host: string): number[] {
  let text = host.replace(/%.*$/, "");
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const fill = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill("0");
  return [...left, ...fill, ...right].map((g) => Number.parseInt(g, 16));
}
