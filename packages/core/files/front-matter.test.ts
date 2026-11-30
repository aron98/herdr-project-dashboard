import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  parseFrontMatterFile,
  serialiseFrontMatterFile,
  splitFrontMatter,
} from "./front-matter.ts";

const Loose = z.looseObject({ body: z.string() });
const ORDER = { fields: ["a", "b"] };

function roundTrip(fields: Record<string, unknown>, body = "") {
  const text = serialiseFrontMatterFile(fields, body, ORDER);
  const result = parseFrontMatterFile(text, Loose);
  if (!result.ok) throw new Error(`${JSON.stringify(result.issues)}\n${text}`);
  return { text, value: result.value };
}

describe("splitFrontMatter", () => {
  test("splits at the first closing line", () => {
    expect(splitFrontMatter("---\na: 1\n---\nbody\n---\nmore\n")).toEqual({
      ok: true,
      value: { frontMatter: "a: 1\n", body: "body\n---\nmore\n" },
    });
  });

  test("allows empty front matter, an empty body and no final newline", () => {
    expect(splitFrontMatter("---\n---\n")).toEqual({
      ok: true,
      value: { frontMatter: "", body: "" },
    });
    expect(splitFrontMatter("---\na: 1\n---")).toEqual({
      ok: true,
      value: { frontMatter: "a: 1\n", body: "" },
    });
  });

  test("needs '---' on the first line and a closing '---' line", () => {
    expect(splitFrontMatter("\n---\na: 1\n---\n").ok).toBe(false);
    expect(splitFrontMatter("--- \na: 1\n---\n").ok).toBe(false);
    expect(splitFrontMatter("---\na: 1\n--- x\n")).toMatchObject({
      ok: false,
      issues: [{ line: 4 }],
    });
  });
});

describe("serialiseFrontMatterFile", () => {
  test("puts known fields first and keeps the body as it is", () => {
    const { text } = roundTrip({ z: 1, b: 2, a: 3 }, "\nBody\n");
    expect(text).toBe("---\na: 3\nb: 2\nz: 1\n---\n\nBody\n");
  });

  test("writes strings that look like other values so they read back as strings", () => {
    const fields = { a: "123", b: "true", c: "null", d: "~", e: "0x1F", f: "# x", g: "a: b" };
    expect(roundTrip(fields).value).toEqual({ ...fields, body: "" });
  });

  test("keeps multi-line strings with whitespace-only lines", () => {
    const fields = { a: "  \n", b: " \n x", c: "x\n ", d: "a\r\nb", e: ["one\ntwo", "x"] };
    expect(roundTrip(fields).value).toEqual({ ...fields, body: "" });
  });

  test("doesn't fold long lines", () => {
    const long = "word ".repeat(40).trim();
    expect(roundTrip({ a: long }).text).toBe(`---\na: ${long}\n---\n`);
  });
});
