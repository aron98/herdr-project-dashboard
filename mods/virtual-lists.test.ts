/**
 * No mod registers a handler inside a row of a virtual list: the app throws
 * there, and the view can't be drawn. `herdr-app check` can't find it, since
 * it never draws the rows; here every mod with such a list is drawn with
 * rows of every kind (`fake-app.ts`).
 *
 * A mod that starts to use a lazy list fails until it has its drawings here.
 */
import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { boardDrawings } from "./board-view/drawings.test-helpers.js";
import { MODS_DIR, modFolders } from "./build.js";
import { descendants, draw, type FakeElement, installFakeApp } from "./fake-app.js";

const app = installFakeApp();

type View = Parameters<typeof draw>[0];

/** Per mod with a lazy list: its view in every state that changes what a row draws. */
const DRAWINGS: Record<string, () => Promise<Map<string, View>>> = {
  "board-view": boardDrawings,
};

/** Whether a mod's code can build a lazy list. */
export function usesLazyList(code: string): boolean {
  if (/\b(?:[vh]_virtual_list|uniform_list)\b/.test(code)) return true;
  // `list` is too common a word: only as an import of `gpui-kit`. A whole
  // module (`import * as kit`, `import("gpui-kit")`) may use it anywhere.
  if (/import\s*\*\s*as\s+\w+\s*from\s*["']gpui-|import\(\s*["']gpui-/.test(code)) return true;
  return [...code.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']gpui-kit["']/g)].some((m) =>
    /\blist\b/.test(m[1] as string),
  );
}

async function sources(mod: string): Promise<string> {
  const folder = join(MODS_DIR, mod);
  const names = (await readdir(folder, { recursive: true })).filter((n) => /\.[cm]?js$/.test(n));
  return (await Promise.all(names.map((n) => readFile(join(folder, n), "utf8")))).join("\n");
}

describe("rows of virtual lists", () => {
  test("every mod with a lazy list is drawn here", async () => {
    const mods = (await modFolders()).map((folder) => basename(folder));
    const listed = await Promise.all(mods.map(async (mod) => usesLazyList(await sources(mod))));
    expect(mods.filter((_, i) => listed[i])).toEqual(Object.keys(DRAWINGS));
  });

  test("lazy lists are found in a mod's code", () => {
    expect(usesLazyList('import { v_virtual_list } from "gpui-base";')).toBe(true);
    expect(usesLazyList('import {\n  div,\n  list as rows,\n} from "gpui-kit";')).toBe(true);
    expect(usesLazyList('import * as kit from "gpui-kit";')).toBe(true);
    expect(usesLazyList('import { div, View } from "gpui-kit";\nconst list = [];')).toBe(false);
  });

  for (const [mod, drawings] of Object.entries(DRAWINGS)) {
    test(`${mod} registers no handler in them`, async () => {
      for (const [name, view] of await drawings()) {
        let root: FakeElement;
        try {
          root = draw(view);
        } catch (error) {
          throw new Error(`${mod}, ${name}: ${(error as Error).message}`);
        }
        const rows = descendants(root).flatMap((el) => el.rows);
        expect({ name, drawn: rows.length > 0 }).toEqual({ name, drawn: true });
      }
    });
  }

  test("the fake app refuses in a row what the app refuses, and only there", () => {
    const lists = {
      v_virtual_list: (row: () => unknown) =>
        app.v_virtual_list("rows", 1, 20, String, () => [row()]),
      h_virtual_list: (row: () => unknown) =>
        app.h_virtual_list("rows", 1, 20, String, () => [row()]),
      uniform_list: (row: () => unknown) => app.uniform_list("rows", 1, String, () => [row()]),
      list: (row: () => unknown) => app.list("rows", 1, String, row),
    };
    for (const build of Object.values(lists)) {
      const drawRow = (row: () => unknown) =>
        draw({ render: () => app.div().child(build(row).on_item_click(() => {})) });
      expect(() => drawRow(() => app.div().bg("#fff").cursor_pointer())).not.toThrow();
      expect(() => drawRow(() => app.div().on_click(() => {}))).toThrow(/`on_click` cannot/);
      expect(() => drawRow(() => app.div().child(app.div().on_mouse_up("left", () => {})))).toThrow(
        /`on_mouse_up` cannot/,
      );
      expect(() => drawRow(() => app.InputState.new())).toThrow(/not allowed while drawing/);
      expect(() => drawRow(() => build(() => app.div()))).toThrow(/another list's item renderer/);
    }
  });
});
