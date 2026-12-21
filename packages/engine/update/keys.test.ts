import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PINNED_KEY_FILES, PINNED_KEYS } from "./keys.ts";
import { parsePublicKey } from "./minisign.ts";

const folder = join(import.meta.dir, "keys");

describe("pinned release keys", () => {
  test("pins the project's Ed25519 key A1D24FCCE303B245", () => {
    expect(PINNED_KEYS.map((k) => k.keyId)).toEqual(["A1D24FCCE303B245"]);
  });

  test("pins every key file in keys/, each named by its own key id", () => {
    const files = readdirSync(folder).filter((name) => name.endsWith(".pub"));
    expect(files.map((name) => name.replace(/\.pub$/, "")).sort()).toEqual(
      Object.keys(PINNED_KEY_FILES).sort(),
    );
    for (const name of files) {
      const text = readFileSync(join(folder, name), "utf8");
      expect(parsePublicKey(text).keyId).toBe(name.replace(/\.pub$/, ""));
      expect(PINNED_KEY_FILES[name.replace(/\.pub$/, "")]).toBe(text);
    }
  });

  test("doesn't pin the retired SLH-DSA key 45EAA5FCA70FCB51", () => {
    expect(PINNED_KEYS.some((k) => k.keyId === "45EAA5FCA70FCB51")).toBe(false);
  });
});
