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
import {
  BADGE_TEXT,
  type Board,
  buildRows,
  cardIssueBadge,
  describeCard,
  geometry,
  linkBadgeAt,
  linkBadges,
  prBadge,
  prBadgeIn,
  prBadgeWidth,
  SIZES,
} from "./board.js";
import {
  type BoardViewUnderTest,
  board,
  boardDrawings,
  boardView,
  card,
  prOf,
} from "./drawings.test-helpers.js";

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
    (x) => linkBadgeAt(model.rows, geo, x, y)?.key === key,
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
    expect([view.hovered, view.hoveredLink]).toEqual(["D-2", "pr"]);
    move(bodyOf("D-2"), null);
    expect([view.hovered, view.hoveredLink]).toEqual(["D-2", null]);
  });

  test("only cards with a pull request have one", () => {
    const row = model.rows.findIndex((r) =>
      r.cells.some((cell) => cell?.kind === "card" && cell.card.key === "D-4"),
    );
    for (let x = 0; x < geo.width; x++) {
      const at = linkBadgeAt(model.rows, geo, x, (row + 0.5) * SIZES.row);
      expect(at === null || at.key !== "D-4").toBe(true);
    }
  });

  /**
   * Adds up the drawn paddings, lines and sizes around each badge, as layout
   * does, and checks that it is hit there and nowhere else. The drawn texts.
   */
  function hitWhereDrawn(shown: Board, available: number): string[] {
    view.board.data = shown;
    view.body = { width: available, height: 600 };
    const model = buildRows(shown);
    const geo = geometry(model.columns, available);
    const root = draw(view);
    const number = (el: FakeElement, name: string) => (argsOf(el, name)?.[0] as number) ?? 0;
    const rows = descendants(root).flatMap((el) => el.rows);
    const texts: string[] = [];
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
        const hit = (x: number, y: number) => linkBadgeAt(model.rows, geo, x, y) !== null;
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
        const text = argsOf(badge.nested[0] as FakeElement, "child")?.[0] as string;
        // What the truncation leaves room for, inside the padding and the line.
        const room = x1 - x0 - 2 * number(badge, "px") - 2 * number(badge, "border");
        if (/conflict|blocked/.test(text)) {
          expect(text.length * BADGE_TEXT * 0.64).toBeLessThanOrEqual(room);
        }
        texts.push(text);
      }
    }
    return texts;
  }

  test("it is hit exactly where the drawn sizes put it", () => {
    expect(hitWhereDrawn(board(), 1200)).toHaveLength(7);
  });

  test("on the narrowest columns the obstacle still shows, hit where it is drawn (§3.1)", () => {
    const shown = board();
    const cells = shown.lanes[0]?.cells as Record<string, ReturnType<typeof card>[]>;
    cells.todo = [
      card("D-2", { pr: prOf(42, { merge: "blocked" }) }),
      card("D-3", { pr: prOf(42, { merge: "conflict" }) }),
      card("D-4", { pr: prOf(1234, { merge: "blocked", checks: "failing" }) }),
      card("D-5", { pr: prOf(4, { merge: "blocked", checks: null }) }),
      card("D-6", { pr: prOf(42) }),
    ];
    const narrow = geometry(buildRows(shown).columns, 700);
    expect(narrow.columns[1]?.width).toBe(SIZES.column);
    const texts = hitWhereDrawn(shown, 700);
    for (const text of ["#42 blocked", "#42 conflict", "blocked", "#4 blocked", "#42 ready ✓"]) {
      expect(texts).toContain(text);
    }
  });

  test("the text gets shorter only as far as the column needs, and the hover line has it all", () => {
    const c = card("D-2", { pr: prOf(42, { merge: "blocked" }) });
    const at = (width: number) =>
      prBadgeIn(c, { ...(geo.columns[1] as (typeof geo.columns)[number]), width });
    expect([400, 215, 200, 190, 170].map((width) => at(width)?.text)).toEqual([
      "#42 ready ✓ blocked",
      "#42 ✓ blocked",
      "#42 ✓ blocked",
      "#42 blocked",
      "blocked",
    ]);
    expect(at(190)?.tip).toBe(prBadge(c)?.tip as string);
  });

  test("a card in a state the mod doesn't know has a neutral glyph, dragged too (§4.6)", async () => {
    const drawn = (await boardDrawings()).get("cards in a state the mod doesn't know, one dragged");
    const root = draw(drawn as BoardViewUnderTest);
    const all = descendants(root);
    const rows = all.flatMap((el) => el.rows).flatMap(descendants);
    const dots = (els: FakeElement[]) => els.filter((el) => argsOf(el, "child")?.[0] === "•");
    // Every card but the one in the collapsed column, which shows a count.
    expect(dots(rows)).toHaveLength(8);
    expect(dots(having(root, "id", "drag-ghost").flatMap(descendants))).toHaveLength(1);
    for (const el of [...all, ...rows]) {
      for (const call of el.calls) if (call.name === "child") expect(call.args[0]).toBeDefined();
    }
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

describe("the issue badge of a linked project (§3.1, §14)", () => {
  const issueOf = (number: number, conflict = false) => ({
    number,
    url: `https://github.com/example/dash/issues/${number}`,
    conflict,
  });
  const linked = board();
  const cells = linked.lanes[0]?.cells as Record<string, ReturnType<typeof card>[]>;
  cells.todo = [
    card("D-2", { pr: prOf(2), issue: issueOf(12) }),
    card("D-3", { issue: issueOf(13, true) }),
  ];
  const rows = buildRows(linked).rows;
  const box = geo.columns[1] as (typeof geo.columns)[number];

  /** The middle of a card's badge of `kind`. */
  function at(key: string, kind: "pr" | "issue"): Point {
    const index = rows.findIndex((row) =>
      row.cells.some((cell) => cell?.kind === "card" && cell.card.key === key),
    );
    const y = (index + 0.5) * SIZES.row;
    const xs = Array.from({ length: geo.width }, (_, x) => x).filter((x) => {
      const hit = linkBadgeAt(rows, geo, x, y);
      return hit?.key === key && hit.kind === kind;
    });
    if (xs.length === 0) throw new Error(`${key} has no ${kind} badge`);
    return { x: ((xs[0] as number) + (xs.at(-1) as number)) / 2, y };
  }

  beforeEach(() => {
    view.board.data = linked;
  });

  test("a click on each badge opens its own page; hovering lights it alone", () => {
    for (const kind of ["issue", "pr"] as const) {
      move(at("D-2", kind), null);
      expect([view.hovered, view.hoveredLink]).toEqual(["D-2", kind]);
      down(at("D-2", kind));
      up(at("D-2", kind));
    }
    down(at("D-3", "issue"));
    up(at("D-3", "issue"));
    expect(cx.opened).toEqual([issueOf(12).url, prOf(2).url, issueOf(13).url]);
    expect(overlays).toEqual([]);
  });

  test("a press on one badge released on the other opens neither", () => {
    down(at("D-2", "issue"));
    up(at("D-2", "pr"));
    expect(cx.opened).toEqual([]);
  });

  test("both are hit exactly where they are drawn", () => {
    const drawn = descendants(draw(view))
      .flatMap((el) => el.rows)
      .flatMap(descendants)
      .filter((el) => argsOf(el, "cursor_pointer") !== undefined && argsOf(el, "w"));
    const [issue, pr] = linkBadges(cells.todo?.[0] as ReturnType<typeof card>, box);
    const widths = drawn.map((el) => argsOf(el, "w")?.[0]);
    expect(widths).toContain(issue?.width as number);
    // The gap between them is no badge.
    const y = at("D-2", "issue").y;
    const right = at("D-2", "issue").x + (issue?.width as number) / 2;
    const left = at("D-2", "pr").x - (pr?.width as number) / 2;
    expect(left - right).toBeCloseTo(SIZES.badgeGap, -1);
    expect(linkBadgeAt(rows, geo, (left + right) / 2, y)).toBeNull();
  });

  test("a waiting conflict marks it, and the hover line names it", () => {
    const [plain, waiting] = cells.todo as ReturnType<typeof card>[];
    expect(cardIssueBadge(plain as ReturnType<typeof card>)).toMatchObject({
      text: "#12",
      colour: "muted",
    });
    expect(cardIssueBadge(waiting as ReturnType<typeof card>)?.colour).toBe("blocked");
    expect(cardIssueBadge(card("D-4"))).toBeNull();
    const tip = cardIssueBadge(waiting as ReturnType<typeof card>)?.tip as string;
    expect(describeCard(buildRows(linked), "D-3", new Date())).toContain(tip);
  });

  test("on a column too narrow for both, the pull request's stays", () => {
    const c = card("D-2", { pr: prOf(42, { merge: "conflict" }), issue: issueOf(1234, true) });
    const kinds = (width: number) => linkBadges(c, { ...box, width }).map((b) => b.kind);
    expect(kinds(420)).toEqual(["issue", "pr"]);
    expect(kinds(SIZES.column)).toEqual(["pr"]);
  });
});
