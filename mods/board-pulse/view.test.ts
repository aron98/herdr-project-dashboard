/** The pulse's Accounts row (§3.1, §7.11), drawn in the fake app (`mods/fake-app.ts`). */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  app,
  click,
  commands,
  draw,
  FakeCx,
  having,
  installFakeApp,
  resetApp,
  textOf,
} from "../fake-app.js";

installFakeApp();

const UNTIL = "2999-01-01T00:00:00Z";
const mark = (until: string) => ({ until, reason: "session" });

interface PulseView {
  init(props: unknown, cx: FakeCx): void;
  render(): unknown;
  accounts: { data: unknown };
}

let view: PulseView;

beforeEach(async () => {
  resetApp();
  const path = `${import.meta.dir}/main.js`;
  const { default: Pulse } = await import(path);
  view = new Pulse();
  view.init({}, new FakeCx());
});
afterEach(resetApp);

const PLACES = {
  "right edge": { edge: "right", vertical: true },
  "left edge": { edge: "left", vertical: true },
  "top edge, as a strip": { edge: "top", vertical: false },
};

for (const [name, placement] of Object.entries(PLACES)) {
  test(`at the ${name}: the marked accounts and when they are back; a click opens the Accounts page`, () => {
    app.placement = placement;
    view.accounts.data = {
      accounts: [
        { name: "company", mark: mark(UNTIL) },
        { name: "spare", mark: null },
        { name: "personal", mark: mark(UNTIL) },
        // Its time has passed: available again, whatever the last answer said.
        { name: "back", mark: mark("2026-01-01T00:00:00Z") },
      ],
    };
    const root = draw(view);
    const [row] = having(root, "id", "pulse-accounts");
    if (row === undefined) throw new Error("no Accounts row");
    expect(textOf(row)).toMatch(/⏸ company .+ {3}⏸ personal /);
    expect(textOf(row)).not.toMatch(/spare|back/);
    if (placement.vertical) expect(textOf(row).split("\n")).toContain("⏸ 2");
    click(root, "pulse-accounts");
    expect(commands).toEqual([
      { name: "tab.new", args: { mod: "board-settings", props: { page: "accounts" } } },
    ]);
  });

  test(`at the ${name}: no row without a marked account, or without a pool`, () => {
    app.placement = placement;
    for (const data of [undefined, { accounts: [] }, { accounts: [{ name: "a", mark: null }] }]) {
      view.accounts.data = data;
      expect(having(draw(view), "id", "pulse-accounts")).toEqual([]);
    }
  });
}
