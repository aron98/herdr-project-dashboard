import { describe, expect, test } from "bun:test";
import { BindError, isLoopback, parseBind, resolveBind } from "./bind.ts";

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

describe("isLoopback", () => {
  test.each([
    "127.0.0.1",
    "127.1.2.3",
    "localhost",
    "LOCALHOST",
    "::1",
    "0:0:0:0:0:0:0:1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
  ])("%s is loopback", (host) => {
    expect(isLoopback(host)).toBe(true);
  });

  test.each([
    "0.0.0.0",
    "10.0.0.1",
    "192.168.1.2",
    "100.64.0.1",
    "::",
    "::2",
    "1::1",
    "::ffff:10.0.0.1",
    "fe80::1",
    "example.com",
    "128.0.0.1",
  ])("%s is not loopback", (host) => {
    expect(isLoopback(host)).toBe(false);
  });
});

describe("resolveBind", () => {
  test("accepts the default", () => {
    expect(resolveBind("127.0.0.1:7317")).toEqual({ hostname: "127.0.0.1", port: 7317 });
  });

  test("refuses other addresses with a message that says why", () => {
    expect(() => resolveBind("0.0.0.0:7317")).toThrow(/only loopback/);
    expect(() => resolveBind("100.64.0.1:7317")).toThrow(BindError);
  });
});
