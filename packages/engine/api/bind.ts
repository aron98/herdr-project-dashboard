/**
 * Bind rules (§13.1). The engine binds to `127.0.0.1:7317` by default. For now
 * only loopback addresses are accepted; private, link-local and public
 * addresses, with their encryption rules, come with the remote control node
 * (plan M10).
 */
import { isIP } from "node:net";

export interface BindAddress {
  /** The host as `Bun.serve` takes it: an IP literal (IPv6 without brackets) or `localhost`. */
  hostname: string;
  /** 0 picks a free port (tests). */
  port: number;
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

/** Whether a host is a loopback address: `127.0.0.0/8`, `::1`, its IPv4-mapped form, or `localhost`. */
export function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost") return true;
  const version = isIP(host);
  if (version === 4) return host.startsWith("127.");
  if (version === 6) {
    const groups = expandIpv6(host);
    const loopbackV6 = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    const mappedV4 =
      groups.slice(0, 5).every((g) => g === 0) &&
      groups[5] === 0xffff &&
      (groups[6] ?? 0) >> 8 === 127;
    return loopbackV6 || mappedV4;
  }
  return false;
}

/**
 * Checks a `bind` value from the config and returns where to listen. Throws a
 * {@link BindError} for anything but a loopback address.
 */
export function resolveBind(bind: string): BindAddress {
  const address = parseBind(bind);
  if (!isLoopback(address.hostname)) {
    throw new BindError(
      bind,
      "only loopback addresses (127.0.0.1, ::1, localhost) are supported; " +
        "reach the engine from elsewhere through an SSH tunnel",
    );
  }
  return address;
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
