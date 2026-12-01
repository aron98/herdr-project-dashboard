import { describe, expect, test } from "bun:test";
import {
  type AddressScope,
  addressScope,
  BindError,
  isLoopback,
  parseBind,
  resolveBind,
} from "./bind.ts";

describe("parseBind", () => {
  test.each([
    ["127.0.0.1:7317", "127.0.0.1", 7317],
    ["localhost:80", "localhost", 80],
    ["[::1]:7317", "::1", 7317],
    ["127.0.0.1:0", "127.0.0.1", 0],
  ])("%s", (bind, hostname, port) => {
    expect(parseBind(bind)).toEqual({ hostname, port });
  });

  test.each(["127.0.0.1", "::1:7317", "[127.0.0.1]:1", "host:70000", ":7317", "a b:1"])(
    "rejects %s",
    (bind) => {
      expect(() => parseBind(bind)).toThrow(BindError);
    },
  );
});

describe("addressScope", () => {
  test.each<[string, AddressScope | undefined]>([
    ["127.0.0.1", "loopback"],
    ["127.1.2.3", "loopback"],
    ["localhost", "loopback"],
    ["LOCALHOST", "loopback"],
    ["::1", "loopback"],
    ["0:0:0:0:0:0:0:1", "loopback"],
    ["::ffff:127.0.0.1", "loopback"],
    ["::ffff:7f00:1", "loopback"],
    ["100.64.0.0", "tailscale"],
    ["100.100.1.2", "tailscale"],
    ["100.127.255.255", "tailscale"],
    ["::ffff:100.64.0.1", "tailscale"],
    ["10.0.0.1", "private"],
    ["10.255.255.255", "private"],
    ["172.16.0.1", "private"],
    ["172.31.255.255", "private"],
    ["192.168.1.2", "private"],
    ["::ffff:10.0.0.1", "private"],
    ["fc00::1", "private"],
    ["fd12:3456:789a::1", "private"],
    ["169.254.1.1", "link-local"],
    ["fe80::1", "link-local"],
    ["fe80::1%eth0", "link-local"],
    ["febf::1", "link-local"],
    ["0.0.0.0", "public"],
    ["::", "public"],
    ["::2", "public"],
    ["1::1", "public"],
    ["128.0.0.1", "public"],
    ["100.63.255.255", "public"],
    ["100.128.0.0", "public"],
    ["172.15.0.1", "public"],
    ["172.32.0.1", "public"],
    ["192.169.0.1", "public"],
    ["169.253.0.1", "public"],
    ["8.8.8.8", "public"],
    ["2001:db8::1", "public"],
    ["fec0::1", "public"],
    ["::ffff:8.8.8.8", "public"],
    ["example.com", undefined],
    ["homelab", undefined],
  ])("%s is %s", (host, scope) => {
    expect(addressScope(host)).toBe(scope);
  });

  test("isLoopback", () => {
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("100.64.0.1")).toBe(false);
  });
});

describe("resolveBind", () => {
  test("accepts the default", () => {
    expect(resolveBind("127.0.0.1:7317")).toEqual({
      hostname: "127.0.0.1",
      port: 7317,
      scope: "loopback",
    });
  });

  // Every combination of address scope, `allow_public_bind` and TLS (§13.1).
  const addresses: [string, AddressScope][] = [
    ["127.0.0.1:7317", "loopback"],
    ["[::1]:7317", "loopback"],
    ["localhost:7317", "loopback"],
    ["100.64.0.1:7317", "tailscale"],
    ["192.168.1.2:7317", "private"],
    ["10.0.0.1:7317", "private"],
    ["172.16.0.1:7317", "private"],
    ["[fd00::1]:7317", "private"],
    ["169.254.0.1:7317", "link-local"],
    ["[fe80::1]:7317", "link-local"],
    ["0.0.0.0:7317", "public"],
    ["[::]:7317", "public"],
    ["203.0.113.5:7317", "public"],
  ];
  const combinations = addresses.flatMap(([bind, scope]) =>
    [false, true].flatMap((allowPublicBind) =>
      [false, true].map((tls) => ({ bind, scope, allowPublicBind, tls })),
    ),
  );

  function allowed(scope: AddressScope, allowPublicBind: boolean, tls: boolean): boolean {
    if (scope === "public" && !allowPublicBind) return false;
    return tls || scope === "loopback" || scope === "tailscale";
  }

  test.each(combinations)(
    "$bind, allow_public_bind $allowPublicBind, TLS $tls",
    ({ bind, scope, allowPublicBind, tls }) => {
      const resolve = () => resolveBind(bind, { allowPublicBind, tls });
      if (allowed(scope, allowPublicBind, tls)) {
        expect(resolve().scope).toBe(scope);
      } else {
        expect(resolve).toThrow(BindError);
      }
    },
  );

  test("a public address without allow_public_bind says how to allow it", () => {
    expect(() => resolveBind("0.0.0.0:7317", { tls: true })).toThrow(/allow_public_bind/);
  });

  test("plain HTTP on a private address says to set up TLS or a tunnel", () => {
    expect(() => resolveBind("192.168.1.2:7317")).toThrow(/tls_cert and tls_key.*SSH tunnel/);
  });

  test("refuses host names other than localhost, whatever the options", () => {
    expect(() => resolveBind("homelab:7317", { allowPublicBind: true, tls: true })).toThrow(
      /IP address or localhost/,
    );
  });
});
