import { describe, expect, test } from "bun:test";
import {
  addPulse,
  cloneName,
  drawerNode,
  hasPulse,
  isShipped,
  type LayoutNode,
  PULSE_FLOAT,
  parseLayout,
  removePulse,
} from "./layout.ts";
import { DEFAULT_WINDOW } from "./testing.ts";

describe("the pulse drawer in a layout", () => {
  test("floats on the main block, right edge, peek 66 (spike S5)", () => {
    const out = addPulse(DEFAULT_WINDOW);
    expect(drawerNode(out)?.floating).toEqual([
      {
        id: "board-pulse",
        content: { mod: "board-pulse" },
        edge: "right",
        align: "center",
        peek: 66,
      },
    ]);
    expect(hasPulse(out)).toBe(true);
    expect(hasPulse(DEFAULT_WINDOW)).toBe(false);
    expect(PULSE_FLOAT.peek).toBe(66);
  });

  test("adding it twice adds it once; removing it gives the layout back", () => {
    const once = addPulse(DEFAULT_WINDOW);
    expect(addPulse(once)).toEqual(once);
    expect(removePulse(once)).toEqual(DEFAULT_WINDOW);
    expect(removePulse(DEFAULT_WINDOW)).toEqual(DEFAULT_WINDOW);
  });

  test("keeps other floating blocks on the node", () => {
    const other = { id: "notes", content: { mod: "notes" }, edge: "left" };
    const layout = structuredClone(DEFAULT_WINDOW);
    (drawerNode(layout) as LayoutNode).floating = [other];
    const out = addPulse(layout);
    expect(drawerNode(out)?.floating?.map((f) => f.id)).toEqual(["notes", "board-pulse"]);
    expect(removePulse(out)).toEqual(layout);
  });

  test("without a main block, the block showing the active tab; with neither, refuses", () => {
    const renamed = structuredClone(DEFAULT_WINDOW);
    const tabArea = renamed.children?.[1]?.children?.[1] as LayoutNode;
    tabArea.id = "tab-area";
    expect(drawerNode(addPulse(renamed))?.id).toBe("tab-area");
    expect(() => addPulse({ id: "root", type: "block", content: { mod: "win98" } })).toThrow(
      "no `main` block",
    );
  });

  test("parseLayout refuses what isn't an object", () => {
    expect(() => parseLayout("[]", "x")).toThrow("x is not a JSON object");
  });
});

describe("shipped layouts", () => {
  test("are those the app's installed.json lists, else Herdr's three", () => {
    const installed = { "layout:main": { json: "1" }, agents: {} };
    expect(isShipped("main", installed)).toBe(true);
    expect(isShipped("terminals", installed)).toBe(false);
    expect(isShipped("mine", installed)).toBe(false);
    expect(isShipped("win98", null)).toBe(true);
    expect(isShipped("mine", null)).toBe(false);
    expect(cloneName("main")).toBe("main-board");
  });
});
