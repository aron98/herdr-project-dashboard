/**
 * The pulse drawer in a layout (spec §3.1 Level 0, §3.3, spike S5): a
 * floating block with `peek` on the layout's `main` block, the active tab's
 * area, so it doesn't cover the tab bar. Pure: the caller reads and writes
 * the layout file.
 */

/** A layout node, as far as install needs to know it. */
export interface LayoutNode {
  id?: string;
  type?: string;
  content?: { tab?: unknown; mod?: unknown };
  children?: LayoutNode[];
  floating?: Record<string, unknown>[];
  [field: string]: unknown;
}

/** The floating block's id, and its mod. */
export const PULSE_FLOAT_ID = "board-pulse";
export const PULSE_MOD = "board-pulse";

/** The drawer: right edge, about 66 px peeking out (spike S5). */
export const PULSE_FLOAT: Readonly<Record<string, unknown>> = Object.freeze({
  id: PULSE_FLOAT_ID,
  content: { mod: PULSE_MOD },
  edge: "right",
  align: "center",
  peek: 66,
});

/** Herdr's own layouts, when the app's `installed.json` can't be read. */
export const SHIPPED_LAYOUTS: readonly string[] = ["main", "terminals", "win98"];

/** Reads a layout file's text. Throws unless it is a JSON object. */
export function parseLayout(text: string, what = "the layout"): LayoutNode {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${what} is not a JSON object`);
  }
  return value as LayoutNode;
}

function nodes(root: LayoutNode): LayoutNode[] {
  const all: LayoutNode[] = [];
  const walk = (node: LayoutNode) => {
    all.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return all;
}

/**
 * The node the drawer floats over: the one with id `main`, else the first
 * block showing the active tab (`content: {tab: "active"}`); null if neither.
 */
export function drawerNode(root: LayoutNode): LayoutNode | null {
  const all = nodes(root);
  return (
    all.find((n) => n.id === "main") ??
    all.find((n) => n.type === "block" && n.content?.tab === "active") ??
    null
  );
}

/** Whether the layout has the drawer (a floating block with its id, anywhere). */
export function hasPulse(root: LayoutNode): boolean {
  return nodes(root).some((n) => (n.floating ?? []).some((f) => f.id === PULSE_FLOAT_ID));
}

/**
 * The layout with the drawer added over {@link drawerNode}; unchanged if it
 * has one already. Throws when the layout has no node for it.
 */
export function addPulse(root: LayoutNode): LayoutNode {
  if (hasPulse(root)) return root;
  const out = structuredClone(root);
  const node = drawerNode(out);
  if (node === null) {
    throw new Error("the layout has no `main` block or block showing the active tab");
  }
  node.floating = [
    ...(node.floating ?? []),
    structuredClone(PULSE_FLOAT) as Record<string, unknown>,
  ];
  return out;
}

/** The layout without the drawer; a `floating` list left empty goes too. */
export function removePulse(root: LayoutNode): LayoutNode {
  if (!hasPulse(root)) return root;
  const out = structuredClone(root);
  for (const node of nodes(out)) {
    if (node.floating === undefined) continue;
    node.floating = node.floating.filter((f) => f.id !== PULSE_FLOAT_ID);
    if (node.floating.length === 0) delete node.floating;
  }
  return out;
}

/** A layout's text as install writes it. */
export function formatLayout(root: LayoutNode): string {
  return `${JSON.stringify(root, null, 2)}\n`;
}

/**
 * Whether a layout is Herdr's own (read-only): the app's `installed.json`
 * lists it as `layout:<name>`. Without that file, the names Herdr ships.
 */
export function isShipped(name: string, installed: Record<string, unknown> | null): boolean {
  if (installed === null) return SHIPPED_LAYOUTS.includes(name);
  return Object.hasOwn(installed, `layout:${name}`);
}

/** The name install gives its clone of a shipped layout. */
export function cloneName(name: string): string {
  return `${name}-board`;
}
