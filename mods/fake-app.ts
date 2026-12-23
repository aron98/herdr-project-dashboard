/**
 * A stand-in for the Herdr app's modules (`gpui-kit`, `gpui-base`, `herdr`),
 * so tests can load a mod's `main.js`, draw it and send it pointer events.
 *
 * Its point is the layout pass: `herdr-app check` renders a mod but never
 * lays it out, so it never calls the item renderer of a virtual list. This
 * does ({@link draw}), and refuses there what the app refuses (`gpui-kit.d.ts`,
 * `v_virtual_list`): registering handlers, creating state, asking for a
 * redraw, and building another list. It says nothing about how things look,
 * nor whether an element has the method called on it.
 */
import { mock } from "bun:test";

/** What the app is doing: some calls are only allowed in some of these. */
let phase: "event" | "render" | "rows" = "event";

type Call = { name: string; args: unknown[] };

/** An element as described by a mod: every method call on it is kept. */
export interface FakeElement {
  readonly kind: string;
  readonly calls: Call[];
  readonly nested: FakeElement[];
  /** The rows a lazy list drew ({@link draw} fills it). */
  readonly rows: FakeElement[];
  /** Draws a lazy list's rows; undefined on other elements. */
  readonly drawRows?: (cx: FakeCx) => unknown[];
  // biome-ignore lint/suspicious/noExplicitAny: any other property is a chainable method.
  [method: string]: any;
}

const OWN = new Set(["kind", "calls", "nested", "rows", "drawRows"]);

function isElement(value: unknown): value is FakeElement {
  return typeof value === "object" && value !== null && Array.isArray((value as FakeElement).calls);
}

function refuseInRows(what: string): void {
  if (phase === "rows") {
    throw new Error(`${what} cannot be registered from a virtual list's item renderer`);
  }
}

function element(kind: string, drawRows?: FakeElement["drawRows"]): FakeElement {
  const own = { kind, calls: [], nested: [], rows: [], drawRows } as unknown as FakeElement;
  const proxy: FakeElement = new Proxy(own, {
    get(target, name) {
      if (typeof name !== "string" || name === "then") return undefined;
      if (OWN.has(name)) return Reflect.get(target, name);
      return (...args: unknown[]) => {
        if (name.startsWith("on_")) refuseInRows(`\`${name}\``);
        if (name === "when") {
          const [condition, branch] = args as [unknown, (el: FakeElement) => FakeElement];
          return condition ? branch(proxy) : proxy;
        }
        // `hover((el) => …)` and the like declare a style at once.
        if (!name.startsWith("on_") && typeof args[0] === "function") {
          (args[0] as (el: FakeElement) => unknown)(element("style"));
        }
        target.calls.push({ name, args });
        for (const arg of args.flat()) if (isElement(arg)) target.nested.push(arg);
        return proxy;
      };
    },
  });
  return proxy;
}

type Rows = (range: { start: number; end: number }, cx: FakeCx) => unknown;

/** A list that draws a range of rows at once; every row is on screen here. */
function rangeList(kind: string, count: number, render: Rows): FakeElement {
  if (phase === "rows") {
    throw new Error("a list cannot be built from inside another list's item renderer");
  }
  return element(kind, (cx) => {
    const rows = render({ start: 0, end: count }, cx);
    if (!Array.isArray(rows) || rows.length !== count) {
      throw new Error("a virtual list's item renderer must return one element per item");
    }
    return rows;
  });
}

/** A constructor of retained state, allowed only outside `render` and layout. */
function state(kind: string, methods: () => object) {
  return {
    new: () => {
      if (phase !== "event") throw new Error(`${kind}.new() is not allowed while drawing`);
      return methods();
    },
  };
}

const inputState = () => ({
  on: () => true,
  value: () => "",
  set_value: () => {},
  release: () => true,
});

/** How far every virtual list is scrolled, in written px; tests set it. */
export const scroll = { y: 0 };

const component = (kind: string) => ({ new: () => element(kind) });

const kit = {
  div: () => element("div"),
  View: class {},
  list: (_id: string, count: number, _key: unknown, render: (i: number, cx: FakeCx) => unknown) =>
    rangeList("list", count, (range, cx) =>
      Array.from({ length: range.end }, (_, i) => render(i, cx)),
    ),
  uniform_list: (_id: string, count: number, _key: unknown, render: Rows) =>
    rangeList("uniform_list", count, render),
};

const base = {
  h_flex: () => element("h_flex"),
  v_flex: () => element("v_flex"),
  v_virtual_list: (_id: string, count: number, _sizes: unknown, _key: unknown, render: Rows) =>
    rangeList("v_virtual_list", count, render),
  h_virtual_list: (_id: string, count: number, _sizes: unknown, _key: unknown, render: Rows) =>
    rangeList("h_virtual_list", count, render),
  Input: component("Input"),
  Popover: component("Popover"),
  Scrollbar: { vertical: () => element("Scrollbar"), horizontal: () => element("Scrollbar") },
  InputState: state("InputState", inputState),
  VirtualListScrollHandle: state("VirtualListScrollHandle", () => ({
    offset: () => ({ x: 0, y: scroll.y }),
    scroll_to_item: () => {},
    release: () => true,
  })),
};

/** The overlays the mod opened (`openOverlay`), oldest first. */
export const overlays: { mod: string; props: Record<string, unknown> }[] = [];

const COLOURS = new Proxy({}, { get: (_target, name) => `#${String(name)}` });

const herdr = {
  agents: () => [],
  checking: () => false,
  closeOverlay: () => {},
  home: () => "/home/person",
  nextCommand: async () => "",
  notify: () => {},
  openOverlay: (overlay: (typeof overlays)[number]) => overlays.push(overlay),
  panes: () => [],
  props: () => ({}),
  readTextFile: async () => "",
  run: () => {},
  setShared: () => {},
  settings: () => ({ zoom: 1 }),
  shared: () => undefined,
  spaces: () => [],
  terminals: () => [],
  theme: () => COLOURS,
};

/** Makes `import … from "gpui-kit"` and the app's other modules resolve to the fakes. */
export function installFakeApp(): typeof kit & typeof base {
  mock.module("gpui-kit", () => kit);
  mock.module("gpui-base", () => base);
  mock.module("herdr", () => herdr);
  mock.module("websocket", () => ({ WebSocket: { connect: async () => ({}) } }));
  return { ...kit, ...base };
}

/** What a mod's handlers get as `cx`: it keeps the addresses opened. */
export class FakeCx {
  opened: string[] = [];
  focus_handle() {
    return { focus: () => {} };
  }
  /** Tasks and timers don't run: a test sets the state they would. */
  timer = { after: () => {}, every: () => {} };
  spawn() {}
  stop_propagation() {}
  open_url(url: string) {
    this.opened.push(url);
  }
  notify() {
    if (phase === "rows") throw new Error("cx.notify() is refused inside a list's item renderer");
  }
}

/** Everything drawn under `root`, itself and the rows of lists included. */
export function descendants(root: FakeElement): FakeElement[] {
  return [root, ...[...root.nested, ...root.rows].flatMap(descendants)];
}

/** The elements with a call `name(arg)`, for example `having(root, "id", "board-hit")`. */
export function having(root: FakeElement, name: string, arg: unknown): FakeElement[] {
  return descendants(root).filter((el) => argsOf(el, name)?.[0] === arg);
}

/** The arguments of the last call of `name` on an element. */
export function argsOf(el: FakeElement, name: string): unknown[] | undefined {
  return el.calls.findLast((call) => call.name === name)?.args;
}

/**
 * Draws a view as the app does: `render`, then layout, which calls the item
 * renderer of every lazy list with all its rows on screen.
 */
export function draw(view: { render(cx: FakeCx): unknown }, cx = new FakeCx()): FakeElement {
  try {
    phase = "render";
    const root = view.render(cx) as FakeElement;
    phase = "rows";
    for (const el of descendants(root)) {
      const rows = el.drawRows?.(cx) ?? [];
      el.rows.push(...(rows as FakeElement[]));
    }
    return root;
  } finally {
    phase = "event";
  }
}
