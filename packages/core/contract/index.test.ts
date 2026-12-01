import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import * as core from "../index.ts";
import { generateContract, jsonSchemaType } from "./index.ts";

const contract = generateContract(core, { generator: "test" });

/** Imports a contract as the mods do: as a plain JavaScript module. */
async function load(text: string): Promise<Record<string, unknown>> {
  const dir = await mkdtemp(join(tmpdir(), "herdr-board-contract-"));
  try {
    const path = join(dir, "contract.js");
    await writeFile(path, text);
    return { ...(await import(path)) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("generateContract", () => {
  test("has a typedef for every schema the core exports", () => {
    const schemas = Object.entries(core).filter(
      ([name, value]) => name.endsWith("Schema") && value instanceof z.ZodType,
    );
    expect(schemas.length).toBeGreaterThan(30);
    for (const [name] of schemas) {
      expect(contract).toMatch(new RegExp(` \\* @typedef \\{.+\\} ${name.slice(0, -6)}\\n`));
    }
  });

  test("writes object schemas field by field, optional ones in brackets", () => {
    expect(contract).toContain(
      [
        " * @typedef {object} ChangeBatch",
        " * @property {string} cursor",
        " * @property {Array<Change>} changes",
        " * @property {boolean} reset",
      ].join("\n"),
    );
    expect(contract).toContain(" * @property {string} [token_file]");
    expect(contract).toContain(" * @property {TicketKey} key");
    expect(contract).toContain(' * @typedef {"epic" | "story" | "task" | "bug"} TicketType');
  });

  test("exports the core's constants, equal and deeply frozen", async () => {
    const module = await load(contract);
    const constants = Object.keys(core).filter((name) => /^[A-Z][A-Z0-9_]*$/.test(name));
    expect(Object.keys(module).sort()).toEqual(constants.sort());
    for (const name of constants) {
      expect(module[name]).toEqual((core as Record<string, unknown>)[name]);
    }
    const defaults = module.CONFIG_DEFAULTS as { review: { max_rounds: number } };
    expect(Object.isFrozen(defaults)).toBe(true);
    expect(Object.isFrozen(defaults.review)).toBe(true);
    expect(module.TICKET_KEY_PATTERN).toBeInstanceOf(RegExp);
  });

  test("is deterministic", () => {
    expect(generateContract(core, { generator: "test" })).toBe(contract);
  });

  test("refuses constants that aren't plain data", () => {
    expect(() => generateContract({ WHEN: new Date() }, { generator: "test" })).toThrow(/WHEN/);
    expect(() => generateContract({ F: { f: () => 1 } }, { generator: "test" })).toThrow(/F/);
    expect(() => generateContract({ N: [Number.NaN] }, { generator: "test" })).toThrow(/N/);
  });
});

describe("jsonSchemaType", () => {
  const cases: [string, unknown, string][] = [
    ["a reference", { $ref: "Ticket" }, "Ticket"],
    ["nothing known", {}, "unknown"],
    ["a constant", { const: "ticket" }, '"ticket"'],
    ["an enum", { enum: ["a", 1] }, '"a" | 1'],
    ["a nullable reference", { anyOf: [{ $ref: "Risk" }, { type: "null" }] }, "Risk | null"],
    ["several types", { type: ["string", "integer"] }, "string | number"],
    ["an array of a union", { type: "array", items: { enum: ["a", "b"] } }, 'Array<"a" | "b">'],
    [
      "a tuple",
      { type: "array", prefixItems: [{ type: "string" }, { type: "number" }] },
      "[string, number]",
    ],
    [
      "an object",
      {
        type: "object",
        properties: { a: { type: "string" }, "b-c": { type: "boolean" } },
        required: ["a"],
      },
      '{ a: string; "b-c"?: boolean }',
    ],
    [
      "a record",
      { type: "object", additionalProperties: { type: "number" } },
      "Record<string, number>",
    ],
    [
      "a partial record",
      {
        type: "object",
        propertyNames: { enum: ["x", "y"] },
        additionalProperties: { type: "number" },
      },
      'Partial<Record<"x" | "y", number>>',
    ],
    [
      "an intersection of unions",
      { allOf: [{ enum: ["a", "b"] }, { $ref: "X" }] },
      '("a" | "b") & X',
    ],
  ];
  for (const [name, schema, type] of cases) {
    test(name, () => expect(jsonSchemaType(schema as never)).toBe(type));
  }
});
