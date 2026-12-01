import { describe, expect, test } from "bun:test";
import { parseProjectConfig } from "./project-file.ts";

describe("parseProjectConfig", () => {
  test("reads a valid project.toml without filling in defaults", () => {
    const result = parseProjectConfig(
      'name = "Herdr dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n',
    );
    expect(result).toEqual({
      ok: true,
      value: { name: "Herdr dashboard", key_prefix: "DASH", repo: "git@example.com:a/b.git" },
    });
  });

  test("reports invalid TOML", () => {
    const result = parseProjectConfig('name = "x\n');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues[0]?.message).toStartWith("invalid TOML");
  });

  test("reports schema problems by path", () => {
    const result = parseProjectConfig('name = "x"\nkey_prefix = "dash"\nrepo = "r"\nextra = 1\n');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const paths = result.issues.map((i) => i.path);
      expect(paths).toContain("key_prefix");
      expect(paths).toContain("");
    }
  });
});
