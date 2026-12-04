import { describe, expect, test } from "bun:test";
import { DEFAULT_WORKFLOW } from "./default.ts";
import {
  ANY_STUB,
  ARROW_SPREAD,
  arrowShapes,
  borderPoint,
  CANVAS_MARGIN,
  canvasSize,
  centre,
} from "./geometry.ts";
import { type WorkflowGraph, workflowGraph } from "./layout.ts";

function twoBoxes(arrows: { from: string; to: string }[]): WorkflowGraph {
  const box = (id: string, x: number) => ({
    id,
    name: id,
    category: "todo" as const,
    order: 1,
    hidden_on_board: false,
    collapsed: false,
    x,
    y: 100,
    width: 180,
    height: 72,
    problems: [],
  });
  return {
    boxes: [box("a", 40), box("b", 400)],
    arrows: arrows.map((a, index) => ({
      index,
      ...a,
      actors: "H",
      guards: 0,
      label: "H",
      problems: [],
    })),
    problems: [],
  };
}

describe("canvas geometry", () => {
  test("the canvas holds the boxes with a margin, and at least the visible area", () => {
    const graph = twoBoxes([]);
    expect(canvasSize(graph)).toEqual({
      width: 580 + CANVAS_MARGIN,
      height: 172 + CANVAS_MARGIN,
    });
    expect(canvasSize(graph, { width: 2000, height: 50 }).width).toBe(2000);
  });

  test("a line leaves a box on its border", () => {
    const box = twoBoxes([]).boxes[0] as WorkflowGraph["boxes"][number];
    expect(centre(box)).toEqual({ x: 130, y: 136 });
    expect(borderPoint(box, { x: 1000, y: 136 })).toEqual({ x: 220, y: 136 });
    expect(borderPoint(box, { x: 130, y: 0 })).toEqual({ x: 130, y: 100 });
    expect(borderPoint(box, { x: 130, y: 136 })).toEqual({ x: 130, y: 136 });
  });

  test("an arrow runs border to border with its head at the target", () => {
    const [shape] = arrowShapes(twoBoxes([{ from: "a", to: "b" }]));
    expect(shape?.start).toEqual({ x: 220, y: 136 });
    expect(shape?.end).toEqual({ x: 400, y: 136 });
    expect(shape?.head[0]).toEqual({ x: 400, y: 136 });
    expect(shape?.label).toEqual({ x: 310, y: 146 });
  });

  test("arrows both ways between two boxes run side by side", () => {
    const shapes = arrowShapes(
      twoBoxes([
        { from: "a", to: "b" },
        { from: "b", to: "a" },
      ]),
    );
    expect(shapes).toHaveLength(2);
    const [ab, ba] = shapes;
    expect(ab?.start.y).not.toBe(ba?.start.y);
    expect(Math.abs((ab?.start.y ?? 0) - (ba?.end.y ?? 0))).toBeCloseTo(ARROW_SPREAD);
  });

  test("a * arrow comes down into its target; unknown ends are left out", () => {
    const graph = twoBoxes([
      { from: "*", to: "b" },
      { from: "a", to: "gone" },
    ]);
    const shapes = arrowShapes(graph);
    expect(shapes).toHaveLength(1);
    expect(shapes[0]?.start).toEqual({ x: 490, y: 100 - ANY_STUB });
    expect(shapes[0]?.end).toEqual({ x: 490, y: 100 });
  });

  test("the default workflow: every transition has an arrow", () => {
    const graph = workflowGraph(DEFAULT_WORKFLOW);
    expect(arrowShapes(graph).map((s) => s.index)).toEqual(graph.arrows.map((a) => a.index));
  });
});

describe("the web board's entry", () => {
  test("bundles without zod, so the web page stays small", async () => {
    const result = await Bun.build({
      entrypoints: [`${import.meta.dir}/for-web.ts`],
      target: "browser",
      minify: true,
    });
    expect(result.success).toBe(true);
    const code = await (result.outputs[0] as Blob).text();
    // zod's bundle is tens of kB; the graph code is a few.
    expect(code.length).toBeLessThan(10_000);
  });
});
