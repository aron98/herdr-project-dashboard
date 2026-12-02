import { describe, expect, test } from "bun:test";
import { parseClientConfig, parseGlobalConfig } from "./global-config-file.ts";

describe("parseGlobalConfig", () => {
  test("reads a valid config.toml without filling in defaults", () => {
    const result = parseGlobalConfig('data_dir = "~/board"\nbind = "127.0.0.1:7400"\n');
    expect(result).toEqual({ ok: true, value: { data_dir: "~/board", bind: "127.0.0.1:7400" } });
  });

  test("reads an empty file as an empty config", () => {
    expect(parseGlobalConfig("")).toEqual({ ok: true, value: {} });
  });

  test("reports invalid TOML", () => {
    const result = parseGlobalConfig('bind = "x\n');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues[0]?.message).toStartWith("invalid TOML");
  });

  test("reports schema problems by path", () => {
    const result = parseGlobalConfig('bind = "nope"\ntls_cert = "c.pem"\nextra = 1\n');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const paths = result.issues.map((i) => i.path);
      expect(paths).toContain("bind");
      expect(paths).toContain("tls_key");
    }
  });
});

describe("parseClientConfig", () => {
  test("reads both keys, and an empty file as an empty config", () => {
    expect(
      parseClientConfig('url = "http://100.64.0.1:7317"\ntoken_file = "~/.config/t"\n'),
    ).toEqual({ ok: true, value: { url: "http://100.64.0.1:7317", token_file: "~/.config/t" } });
    expect(parseClientConfig("")).toEqual({ ok: true, value: {} });
  });

  test("reports a url with a path and unknown keys", () => {
    const result = parseClientConfig('url = "http://host:1/v1"\nextra = 1\n');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((i) => i.path)).toContain("url");
  });
});
