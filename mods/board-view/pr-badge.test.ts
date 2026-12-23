/**
 * A card's pull request badge (§3.1 Level 2), through the view itself drawn
 * by the fake app: where it is, and that only a click on it opens the pull
 * request.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  argsOf,
  descendants,
  draw,
  FakeCx,
  type FakeElement,
  having,
  installFakeApp,
  overlays,
  scroll,
} from "../fake-app.js";
import { buildRows, geometry, prBadgeAt, prBadgeWidth, SIZES } from "./board.js";
import { type BoardViewUnderTest, board, boardView, prOf } from "./drawings.test-helpers.js";

installFakeApp();

const model = buildRows(board());
const geo = geometry(model.columns, 1200);
type Point = { x: number; y: number };

/** The middle of a card's badge, in the list's content, found by scanning its row. */
function badgeOf(key: string): Point {
  const index = model.rows.findIndex((row) =>
    row.cells.some((cell) => cell?.kind === "card" && cell.card.key === key),
  );
  const y = (index + 0.5) * SIZES.row;
  const xs = Array.from({ length: geo.width }, (_, x) => x).filter(
    (x) => prBadgeAt(model.rows, geo, x, y)?.key === key,
  );
  if (xs.length === 0) throw new Error(`${key} has no badge`);
  return { x: ((xs[0] as number) + (xs.at(-1) as number)) / 2, y };
}

/** The same card, left of its badge. */
const bodyOf = (key: string): Point => ({ x: badgeOf(key).x - 120, y: badgeOf(key).y });

let view: BoardViewUnderTest;
let cx: FakeCx;

/** Sends the pointer to the view as the app does; each event meets a fresh drawing. */
function send(names: string[], at: Point, extra: object = {}) {
  const event = { local_position: at, click_count: 1, ...extra };
  const area = having(draw(view), "id", "board-hit")[0] as FakeElement;
  for (const name of names) {
    const handler = argsOf(area, name)?.at(-1);
    if (typeof handler !== "function") throw new Error(`no ${name} on the list's area`);
    handler(event, cx);
  }
}
const down = (at: Point) => send(["on_mouse_down"], at);
const move = (at: Point, pressed_button: "left" | null = "left") =>
  send(["on_window_mouse_move", "on_mouse_move"], at, { pressed_button });
/** Which of the two release handlers the app calls first isn't documented. */
let releaseOrder = ["on_window_mouse_up", "on_mouse_up"];
const up = (at: Point, click_count = 1) => send(releaseOrder, at, { click_count });
/** A release outside the list's area reaches only the window's handler. */
const upOutside = (at: Point) => send(["on_window_mouse_up"], at);

beforeEach(async () => {
  view = await boardView();
  cx = new FakeCx();
  overlays.length = 0;
  scroll.y = 0;
});

for (const order of [
  ["on_window_mouse_up", "on_mouse_up"],
  ["on_mouse_up", "on_window_mouse_up"],
]) {
  describe(`the pull request badge, ${order[0]} first`, () => {
    beforeEach(() => {
      releaseOrder = order;
    });

    test("a click opens the pull request, not the ticket", () => {
      down(badgeOf("D-2"));
      up(badgeOf("D-2"));
      expect(cx.opened).toEqual([prOf(2).url]);
      expect(overlays).toEqual([]);
      // The next click on the card is a click on the card.
      down(bodyOf("D-2"));
      up(bodyOf("D-2"));
      expect(cx.opened).toHaveLength(1);
      expect(overlays.map((o) => o.props.ticket)).toEqual(["D-2"]);
    });

    test("a double-click opens it once", () => {
      down(badgeOf("D-2"));
      up(badgeOf("D-2"), 1);
      down(badgeOf("D-2"));
      up(badgeOf("D-2"), 2);
      expect(cx.opened).toEqual([prOf(2).url]);
      expect(overlays).toEqual([]);
    });

    test("a card dropped on another card's badge opens nothing", () => {
      down(bodyOf("D-2"));
      move(badgeOf("D-7"));
      expect(view.drag?.phase).toBe("dragging");
      up(badgeOf("D-7"));
      expect(view.drag).toMatchObject({ phase: "moving", over: "doing" });
      expect(cx.opened).toEqual([]);
      expect(overlays).toEqual([]);
    });

    test("a card dragged back onto its own badge opens nothing", () => {
      down(bodyOf("D-2"));
      move(bodyOf("D-3"));
      move(badgeOf("D-2"));
      up(badgeOf("D-2"));
      expect(cx.opened).toEqual([]);
      expect(overlays).toEqual([]);
    });

    test("a release on a badge without a press on it opens nothing", () => {
      up(badgeOf("D-2"));
      expect(cx.opened).toEqual([]);
    });

    test("a press on a badge starts no drag, and is no click after moving away", () => {
      down(badgeOf("D-2"));
      move(badgeOf("D-7"));
      expect(view.drag).toBeNull();
      up(badgeOf("D-7"));
      expect(cx.opened).toEqual([]);
      down(badgeOf("D-2"));
      move(bodyOf("D-2"));
      move(badgeOf("D-2"));
      up(badgeOf("D-2"));
      expect(cx.opened).toEqual([]);
      expect(overlays).toEqual([]);
    });

    test("a press released elsewhere, seen or not, is forgotten", () => {
      down(badgeOf("D-2"));
      upOutside({ x: -50, y: -50 });
      up(badgeOf("D-2"));
      expect(cx.opened).toEqual([]);
      // Released outside the window: the next move has no button down.
      down(badgeOf("D-2"));
      move(badgeOf("D-2"), null);
      up(badgeOf("D-2"));
      expect(cx.opened).toEqual([]);
    });

    test("while a dropped card waits for the engine, a badge isn't clickable", () => {
      down(bodyOf("D-2"));
      move(bodyOf("D-7"));
      up(bodyOf("D-7"));
      down(badgeOf("D-3"));
      up(badgeOf("D-3"));
      expect(cx.opened).toEqual([]);
      expect(view.drag?.phase).toBe("moving");
    });

    test("in a scrolled list the badge under the pointer counts", () => {
      scroll.y = SIZES.row;
      const at = { x: badgeOf("D-3").x, y: badgeOf("D-3").y - SIZES.row };
      down(at);
      up(at);
      expect(cx.opened).toEqual([prOf(3).url]);
    });
  });
}

describe("where the badge is", () => {
  test("hovering it lights it, and leaving it for the card's title doesn't", () => {
    move(badgeOf("D-2"), null);
    expect([view.hovered, view.hoveredPr]).toEqual(["D-2", true]);
    move(bodyOf("D-2"), null);
    expect([view.hovered, view.hoveredPr]).toEqual(["D-2", false]);
  });

  test("only cards with a pull request have one", () => {
    const row = model.rows.findIndex((r) =>
      r.cells.some((cell) => cell?.kind === "card" && cell.card.key === "D-4"),
    );
    for (let x = 0; x < geo.width; x++) {
      const at = prBadgeAt(model.rows, geo, x, (row + 0.5) * SIZES.row);
      expect(at === null || at.key !== "D-4").toBe(true);
    }
  });

  /** Adds up the drawn paddings, lines and sizes around the badge, as layout does. */
  test("it is hit exactly where the drawn sizes put it", () => {
    const root = draw(view);
    const number = (el: FakeElement, name: string) => (argsOf(el, name)?.[0] as number) ?? 0;
    const rows = descendants(root).flatMap((el) => el.rows);
    let checked = 0;
    for (const [index, row] of rows.entries()) {
      const cells = row.nested.slice(1);
      for (const [column, cell] of cells.entries()) {
        const box = geo.columns[column] as (typeof geo.columns)[number];
        const card = cell.nested[0];
        const badge = card?.nested.find((el) => argsOf(el, "cursor_pointer") !== undefined);
        if (card === undefined || badge === undefined) continue;
        expect(card.nested.at(-1)).toBe(badge);
        expect(argsOf(badge, "flex_none")).toBeDefined();
        const inset = number(cell, "p") + number(card, "border");
        const right = box.x + number(cell, "w") - number(cell, "border_r") - inset;
        const x1 = right - number(card, "px");
        const x0 = x1 - number(badge, "w");
        const above = number(row, "border_t");
        const middle = index * SIZES.row + (above + number(row, "h")) / 2;
        const y0 = middle - number(badge, "h") / 2;
        const y1 = middle + number(badge, "h") / 2;
        const hit = (x: number, y: number) => prBadgeAt(model.rows, geo, x, y) !== null;
        const [mx, my] = [(x0 + x1) / 2, (y0 + y1) / 2];
        expect([hit(x0, my), hit(x1 - 0.1, my), hit(mx, y0), hit(mx, y1 - 0.1)]).toEqual([
          true,
          true,
          true,
          true,
        ]);
        expect([hit(x0 - 0.1, my), hit(x1, my), hit(mx, y0 - 0.1), hit(mx, y1)]).toEqual([
          false,
          false,
          false,
          false,
        ]);
        checked++;
      }
    }
    expect(checked).toBe(7);
  });

  test("on the narrowest column it leaves room for the card's key", () => {
    const box = {
      column: model.columns[1],
      x: 0,
      width: SIZES.column,
    } as (typeof geo.columns)[number];
    const inner = SIZES.column - 21;
    expect(prBadgeWidth("#4 ready ✓", box)).toBeLessThan(inner - SIZES.cardStart + 1);
    expect(prBadgeWidth("#1234 ready ✓ conflict", box)).toBe(inner - SIZES.cardStart);
  });
});
