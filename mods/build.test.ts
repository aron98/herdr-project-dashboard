import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, bundleFiles, libFiles, MOD_BUNDLES, modFolders, outdated } from "./build.ts";

describe("the committed mods", () => {
  test("have up-to-date lib/ folders and contract (run: bun run build:mods)", async () => {
    expect(await outdated()).toEqual([]);
  });

  test("every mod gets the contract and the shared modules", async () => {
    const names = [...(await libFiles()).keys()].sort();
    expect(names).toEqual([
      "board-agent.js",
      "board-client.js",
      "board-form.js",
      "board-io.js",
      "board-pause.js",
      "board-sync.js",
      "board-toasts.js",
      "contract.js",
    ]);
    expect((await modFolders()).length).toBeGreaterThan(0);
  });
});

describe("bundles", () => {
  test("board-ticket gets the ticket dialog's rules, without zod or structuredClone", async () => {
    const [bundle] = MOD_BUNDLES["board-ticket"] ?? [];
    if (!bundle) throw new Error("no bundle for board-ticket");
    const files = await bundleFiles(bundle);
    expect([...files.keys()]).toEqual(["ticket-dialog.js", "ticket-dialog.d.ts"]);
    const code = files.get("ticket-dialog.js") as string;
    expect(code).not.toContain("structuredClone");
    // Only the model's values, not its schemas: the bundle stays small.
    expect(code.length).toBeLessThan(30_000);
    const dir = await mkdtemp(join(tmpdir(), "herdr-board-bundle-"));
    try {
      await writeFile(join(dir, "ticket-dialog.js"), code);
      const original = globalThis.structuredClone;
      Reflect.deleteProperty(globalThis, "structuredClone");
      try {
        const m = await import(join(dir, "ticket-dialog.js"));
        expect(m.CHOICES.risk).toEqual(["", "low", "med", "high"]);
        expect(m.buildPatch({ title: "A", labels: ["x"] }, { title: "B", labels: "x" })).toEqual({
          title: "B",
        });
        expect(m.checkedCount([{ ref: "a", checked: false, children: [{ ref: "b" }] }])).toEqual({
          checked: 1,
          total: 2,
        });
      } finally {
        globalThis.structuredClone = original;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("board-workflow gets the workflow editor's model, which runs without structuredClone", async () => {
    const [bundle] = MOD_BUNDLES["board-workflow"] ?? [];
    if (!bundle) throw new Error("no bundle for board-workflow");
    const files = await bundleFiles(bundle);
    expect([...files.keys()]).toEqual(["workflow-editor.js", "workflow-editor.d.ts"]);
    const code = files.get("workflow-editor.js") as string;
    expect(code).not.toContain("structuredClone");
    // The app's script runtime has no structuredClone: load the bundle without it.
    const dir = await mkdtemp(join(tmpdir(), "herdr-board-bundle-"));
    try {
      await writeFile(join(dir, "editor.js"), code);
      const original = globalThis.structuredClone;
      Reflect.deleteProperty(globalThis, "structuredClone");
      try {
        const m = await import(join(dir, "editor.js"));
        const { DEFAULT_WORKFLOW } = await import("@herdr-board/core");
        const editor = m.createEditor(DEFAULT_WORKFLOW, { profiles: ["implementer", "reviewer"] });
        const added = m.addState(editor, { name: "QA review" });
        expect(added.ok).toBe(true);
        expect(m.editorGraph(added.editor).boxes).toHaveLength(10);
        // A new todo state reaches no done state yet: validation marks it.
        expect(m.canSave(added.editor)).toBe(false);
        expect(added.editor.problems.map((p: { state?: string }) => p.state)).toContain(
          "qa_review",
        );
        expect(m.validateWorkflow(DEFAULT_WORKFLOW, { profiles: [] }).ok).toBe(false);
      } finally {
        globalThis.structuredClone = original;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("build", () => {
  let mods: string;
  beforeEach(async () => {
    mods = await mkdtemp(join(tmpdir(), "herdr-board-mods-"));
    await mkdir(join(mods, "shared"));
    await writeFile(join(mods, "shared", "a.js"), "export const a = 1;\n");
    await writeFile(join(mods, "shared", "a.test.js"), "test\n");
    await mkdir(join(mods, "board-x"));
    await writeFile(join(mods, "board-x", "mod.json"), "{}");
    await mkdir(join(mods, "not-a-mod"));
  });
  afterEach(() => rm(mods, { recursive: true, force: true }));

  test("writes lib/ into mod folders only, then has nothing left to do", async () => {
    const shared = join(mods, "shared");
    expect(await build(mods, shared)).toEqual([
      "shared/contract.js",
      "board-x/lib/contract.js",
      "board-x/lib/a.js",
    ]);
    const copy = await readFile(join(mods, "board-x/lib/a.js"), "utf8");
    expect(copy).toBe(
      "// Copied by mods/build.ts from mods/shared/a.js; do not edit.\nexport const a = 1;\n",
    );
    expect(await readFile(join(mods, "board-x/lib/contract.js"), "utf8")).toContain(
      "@typedef {object} Ticket",
    );
    expect(await outdated(mods, shared)).toEqual([]);

    await writeFile(join(shared, "a.js"), "export const a = 2;\n");
    expect(await outdated(mods, shared)).toEqual(["board-x/lib/a.js"]);
  });
});
