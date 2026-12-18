import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { parse } from "smol-toml";
import {
  editToml,
  editTomlInPlace,
  editTomlReport,
  formatValue,
  type TomlTable,
  tomlLines,
} from "./toml-edit.ts";

const CONFIG = `# Engine settings
data_dir = "~/data"   # where data lives
max_agents = 3 # three at once
stop_grace = "2m"

[review]
human = "risk"   # how
max_rounds = 3

# The implementer
[agents.implementer]
argv = ["claude"]
sandbox = "none"

# The reviewer
[agents.reviewer]
argv = [
  "claude", # the command
  "--verbose",
]

[nodes.self]
roles = ["control", "worker"]

[inbox.weights]
agent_blocked = 100
`;

/** The file's values with `change` applied to a copy. */
function changed(text: string, change: (values: TomlTable) => void): TomlTable {
  const values = structuredClone({ ...(parse(text) as TomlTable) }) as TomlTable;
  change(values);
  return values;
}

function table(values: TomlTable, key: string): TomlTable {
  return values[key] as TomlTable;
}

describe("editToml", () => {
  test("keeps the text as it is when nothing changes", () => {
    expect(editToml(CONFIG, parse(CONFIG) as TomlTable)).toBe(CONFIG);
  });

  test("replaces a value where it is written, keeping the comment on its line", () => {
    const text = editToml(
      CONFIG,
      changed(CONFIG, (v) => {
        v.max_agents = 5;
        table(v, "review").human = "always";
      }),
    );
    expect(text).toBe(
      CONFIG.replace("max_agents = 3 # three", "max_agents = 5 # three").replace(
        'human = "risk"   # how',
        'human = "always"   # how',
      ),
    );
  });

  test("removes a setting with the comment on its line", () => {
    const text = editToml(
      CONFIG,
      changed(CONFIG, (v) => {
        delete v.data_dir;
      }),
    );
    expect(text).toBe(CONFIG.replace('data_dir = "~/data"   # where data lives\n', ""));
  });

  test("adds a setting at the end of its table, before the next table's comment", () => {
    const text = editToml(
      CONFIG,
      changed(CONFIG, (v) => {
        v.due_warning = "5d";
        table(v, "review").extra = 1;
      }),
    );
    expect(text).toContain('stop_grace = "2m"\ndue_warning = "5d"\n\n[review]');
    expect(text).toContain("max_rounds = 3\nextra = 1\n\n# The implementer\n[agents.implementer]");
  });

  test("adds a new table at the end of the file", () => {
    const text = editToml(
      CONFIG,
      changed(CONFIG, (v) => {
        (v.nodes as TomlTable)["gpu-box"] = { roles: ["worker"], max_agents: 4 };
        v.integrate = { mode: "merge" };
      }),
    );
    expect(text).toBe(
      `${CONFIG}\n[nodes.gpu-box]\nroles = ["worker"]\nmax_agents = 4\n\n[integrate]\nmode = "merge"\n`,
    );
  });

  test("removes a table with its header, its body and the comment above it", () => {
    const text = editToml(
      CONFIG,
      changed(CONFIG, (v) => {
        delete (v.agents as TomlTable).reviewer;
      }),
    );
    expect(text).not.toContain("reviewer");
    expect(text).not.toContain("--verbose");
    expect(text).toContain('sandbox = "none"\n\n[nodes.self]');
  });

  test("replaces a profile's settings, keeping those that stay", () => {
    const text = editToml(
      CONFIG,
      changed(CONFIG, (v) => {
        (v.agents as TomlTable).implementer = { argv: ["claude"], sandbox: "omac", task: "send" };
      }),
    );
    expect(text).toContain(
      '# The implementer\n[agents.implementer]\nargv = ["claude"]\nsandbox = "omac"\ntask = "send"\n',
    );
  });

  test("writes a multi-line value again on one line when it changes", () => {
    const text = editToml(
      CONFIG,
      changed(CONFIG, (v) => {
        table(table(v, "agents"), "reviewer").argv = ["opencode"];
      }),
    );
    expect(text).toContain('[agents.reviewer]\nargv = ["opencode"]\n\n[nodes.self]');
  });

  test("writes an inline table again as a whole", () => {
    const source = 'name = "x"\nreview = { human = "risk", max_rounds = 2 } # inline\n';
    const text = editToml(
      source,
      changed(source, (v) => {
        table(v, "review").human = "never";
      }),
    );
    expect(text).toBe('name = "x"\nreview = { human = "never", max_rounds = 2 } # inline\n');
  });

  test("adds beside settings written with dotted keys", () => {
    const source = 'review.human = "risk"\n\n[nodes.self]\nroles = ["control"]\n';
    const text = editToml(
      source,
      changed(source, (v) => {
        table(v, "review").max_rounds = 4;
      }),
    );
    expect(text).toBe(
      'review.human = "risk"\nreview.max_rounds = 4\n\n[nodes.self]\nroles = ["control"]\n',
    );
  });

  test("adds a root setting above the first table when the root has none", () => {
    const source = "# settings\n\n# review\n[review]\nhuman = 'risk'\n";
    const text = editToml(
      source,
      changed(source, (v) => {
        v.max_agents = 2;
      }),
    );
    expect(text).toBe("# settings\n\nmax_agents = 2\n\n# review\n[review]\nhuman = 'risk'\n");
  });

  test("writes into an empty file and one without a final newline", () => {
    expect(editToml("", { max_agents: 2, review: { human: "never" } })).toBe(
      'max_agents = 2\n\n[review]\nhuman = "never"\n',
    );
    expect(editToml("a = 1", { a: 1, b: 2 })).toBe("a = 1\nb = 2\n");
  });

  test("removes the last table and keeps an empty one wanted", () => {
    expect(editToml("a = 1\n\n[review]\nhuman = 'x'\n", { a: 1 })).toBe("a = 1\n\n");
    expect(editToml("a = 1\n", { a: 1, review: {} })).toBe("a = 1\n\n[review]\n");
  });

  test("changes a table into a value and back", () => {
    const source = "[x]\na = 1\n";
    expect(parse(editToml(source, { x: 3 }))).toEqual({ x: 3 });
    expect(parse(editToml("x = 3\n", { x: { a: 1 } }))).toEqual({ x: { a: 1 } });
  });

  test("keeps quoted keys and strings that need escapes", () => {
    const source = '[weights]\n"odd key" = 1\n';
    const wanted = { weights: { "odd key": 2, other: 'say "hi"\n' } };
    const text = editToml(source, wanted);
    expect(text).toBe('[weights]\n"odd key" = 2\nother = "say \\"hi\\"\\n"\n');
    expect(parse(text)).toEqual(wanted);
  });

  test("always gives the wanted values (property)", () => {
    const leaf = fc.oneof(
      fc.string({ maxLength: 8 }),
      fc.integer({ min: -1000, max: 1000 }),
      fc.boolean(),
      fc.array(fc.string({ maxLength: 4 }), { maxLength: 3 }),
    );
    const key = fc.constantFrom("a", "b", "c", "d-e", "f g");
    const values = fc.dictionary(
      key,
      fc.oneof(leaf, fc.dictionary(key, fc.oneof(leaf, fc.dictionary(key, leaf)))),
    );
    fc.assert(
      fc.property(values, values, (before, after) => {
        const start = editTomlInPlace("# start\n", before as TomlTable);
        expect(start).toBeDefined();
        const text = editTomlInPlace(start as string, after as TomlTable);
        expect(text).toBeDefined();
        // Empty tables may stay or go: a bare header means the same to the engine.
        expect(pruned(parse(text as string))).toEqual(pruned(after));
      }),
      { numRuns: 300 },
    );
  });
});

function pruned(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const p = pruned(v);
    if (typeof p === "object" && p !== null && !Array.isArray(p) && Object.keys(p).length === 0) {
      continue;
    }
    copy[k] = p;
  }
  return copy;
}

describe("formatValue", () => {
  test("writes values inline", () => {
    expect(formatValue(["a", 1, true])).toBe('["a", 1, true]');
    expect(formatValue({ a: 1, "b c": "d" })).toBe('{ a = 1, "b c" = "d" }');
    expect(formatValue(1.5)).toBe("1.5");
  });
});

describe("editTomlReport", () => {
  test("says when a change couldn't be placed and the file was written afresh", () => {
    // Arrays of tables aren't placed in the text: the file is written afresh.
    const text = "# mine\n[[a]]\nx = 1\n";
    const report = editTomlReport(text, { a: [{ x: 2 }] });
    expect(report.rewritten).toBe(true);
    expect(parse(report.text)).toEqual({ a: [{ x: 2 }] });
    expect(report.text).not.toContain("# mine");
  });

  test("an edit in place, or a file without text, isn't a rewrite", () => {
    expect(editTomlReport("# mine\nx = 1\n", { x: 2 })).toEqual({
      text: "# mine\nx = 2\n",
      rewritten: false,
    });
    expect(editTomlReport("", { a: [{ x: 2 }] }).rewritten).toBe(false);
  });
});

describe("tomlLines", () => {
  test("names the line of each setting and table by its dotted path", () => {
    const text = [
      "# The project", // 1
      'key_prefix = "WEB"', // 2
      "", // 3
      "[review]", // 4
      "max_rounds = 3 # three", // 5
      "", // 6
      "[agents.helper]", // 7
      "argv = [", // 8
      '  "claude",', // 9
      "]", // 10
      'sandbox = "omac"', // 11
      'cleanup.terminals = "never"', // 12
      "",
    ].join("\n");
    expect(tomlLines(text)).toEqual({
      key_prefix: 2,
      review: 4,
      "review.max_rounds": 5,
      "agents.helper": 7,
      "agents.helper.argv": 8,
      "agents.helper.sandbox": 11,
      "agents.helper.cleanup.terminals": 12,
    });
  });

  test("is empty for text it can't read, and for no text", () => {
    expect(tomlLines("[review\nmax_rounds = 1\n")).toEqual({});
    expect(tomlLines("")).toEqual({});
  });
});
