/**
 * The inbox view with the items that open under their line, drawn in the
 * fake app (`mods/fake-app.ts`): an `elevation` item (§7.12), the pool's
 * `accounts_exhausted` item (§7.11) and a stopped run whose restart approves
 * permission sets again. Each has its own keys and question.
 */
import { beforeEach, expect, test } from "bun:test";
import {
  argsOf,
  click as clickOn,
  commands,
  descendants,
  draw,
  FakeCx,
  having,
  installFakeApp,
  LiveCx,
} from "../fake-app.js";
import type { InboxEntry } from "./inbox.js";

installFakeApp();

const SINCE = "2026-12-01T08:00:00Z";
const UNTIL = "2999-01-01T00:00:00Z";

const ELEVATION = {
  id: "elevation:dash:DASH-1",
  kind: "elevation",
  project: "dash",
  ticket: "DASH-1",
  title: "Send it",
  since: SINCE,
  rank: 1,
  elevation: { sets: [], marks: [], refusal: null },
} as unknown as InboxEntry;

const EXHAUSTED = {
  id: "accounts_exhausted",
  kind: "accounts_exhausted",
  project: null,
  ticket: null,
  title: null,
  since: SINCE,
  rank: 2,
  until: UNTIL,
  waiting: [
    { ticket: "DASH-2", title: "Next", run_kind: "implement", run: null, handoff: false },
    { ticket: null, title: null, run_kind: "plan", run: "r_plan", handoff: true },
    {
      ticket: null,
      title: "What is stuck",
      run_kind: "chat",
      run: "r_chat",
      chat: "c_00000000000a",
      handoff: true,
    },
  ].map((wait) => ({ project: "dash", until: UNTIL, since: SINCE, ...wait })),
} as unknown as InboxEntry;

const STOPPED = {
  id: "agent_stopped:r_3",
  kind: "agent_stopped",
  project: "dash",
  ticket: "DASH-3",
  title: "Go on",
  since: SINCE,
  rank: 3,
  run: "r_3",
  run_kind: "implement",
  state_category: "active",
  restart_sets: ["mail"],
} as unknown as InboxEntry;

interface InboxView {
  init(props: unknown, cx: FakeCx): void;
  render(cx: FakeCx): unknown;
  inbox: { data: { items: InboxEntry[] } };
  selected: number;
  confirming: { item: string; run: string; action: string } | null;
  signing: { item: string; action: string } | null;
  ending: { item: string; run: string } | null;
  acting: string | null;
  done: string | null;
  message: string | null;
  client: {
    request(method: string, path: string): Promise<unknown>;
    get(path: string): Promise<unknown>;
  };
}

let view: InboxView;

beforeEach(async () => {
  // `main.js` is plain JavaScript outside `tsconfig.json`: loaded by a path `tsc` doesn't follow.
  const path = `${import.meta.dir}/main.js`;
  const { default: BoardInbox } = await import(path);
  view = new BoardInbox();
  view.init({}, new FakeCx());
  view.inbox.data = { items: [ELEVATION, EXHAUSTED, STOPPED] };
});

/** The ids drawn, in order. */
const ids = () =>
  descendants(draw(view)).flatMap((el) => {
    const id = argsOf(el, "id")?.[0];
    return typeof id === "string" ? [id] : [];
  });

/** Every text drawn. */
const text = () =>
  descendants(draw(view))
    .flatMap((el) => el.calls.filter((c) => c.name === "child").map((c) => c.args[0]))
    .filter((child) => typeof child === "string")
    .join("\n");

function press(key: string): void {
  const [root] = having(draw(view), "id", "board-inbox");
  const handler = root && argsOf(root, "on_key_down")?.[0];
  (handler as (e: { key: string }, cx: FakeCx) => void)({ key }, new FakeCx());
}

function click(id: string): void {
  const [el] = having(draw(view), "id", id);
  if (el === undefined) throw new Error(`${id} isn't drawn`);
  const handler = argsOf(el, "on_click")?.[0];
  (handler as (e: unknown, cx: FakeCx) => void)({}, new FakeCx());
}

test("only the selected line is open, each kind with its own part; no id is drawn twice", () => {
  const parts = [
    `elevation-${ELEVATION.id}`,
    `waiting-${EXHAUSTED.id}`,
    `run-actions-${STOPPED.id}`,
  ];
  for (const [i, part] of parts.entries()) {
    view.selected = i;
    const drawn = ids();
    expect(parts.filter((p) => drawn.includes(p))).toEqual([part]);
    expect(drawn.length).toBe(new Set(drawn).size);
  }
});

test("a and x ask about the sets only; on the pool's item no key asks", () => {
  press("x");
  expect(view.signing).toMatchObject({ item: ELEVATION.id, action: "refuse" });
  // The question holds the keys: j doesn't move away from it, Esc drops it.
  press("j");
  expect(view.selected).toBe(0);
  press("escape");
  expect(view.signing).toBeNull();

  press("j");
  expect(view.selected).toBe(1);
  for (const key of ["a", "x", "r", "t", "c"]) press(key);
  expect([view.signing, view.confirming, view.acting]).toEqual([null, null, null]);
});

test("a waiting planning run's Cancel asks, and a sign-off under way holds it back", () => {
  view.selected = 1;
  view.acting = ELEVATION.id;
  click("cancel-r_plan");
  expect(view.confirming).toBeNull();
  view.acting = null;
  click("cancel-r_plan");
  expect(view.confirming).toEqual({ item: EXHAUSTED.id, run: "r_plan", action: "cancel" });
  expect(text()).toContain("the run is cancelled.");
});

test("a restart that approves sets again names them, and starts once confirmed", () => {
  view.selected = 2;
  press("r");
  expect(view.confirming).toEqual({ item: STOPPED.id, run: "r_3", action: "restart" });
  expect(text()).toContain("Restart DASH-3? This approves mail again for the new run.");
  expect(view.acting).toBeNull();
  click("confirm-r_3");
  expect(view.confirming).toBeNull();
  expect(view.acting).toBe("r_3");
});

test("an item about a chat's run opens the chat", () => {
  const item = { id: "agent_blocked:r_c", kind: "agent_blocked", project: "dash", ticket: null };
  const chat = { ...item, title: "Hi", since: SINCE, rank: 1, run: "r_c", run_kind: "chat" };
  view.inbox.data = { items: [{ ...chat, chat: "c_00000000000b" } as unknown as InboxEntry] };
  commands.length = 0;
  press("enter");
  expect(commands).toEqual([
    {
      name: "tab.new",
      args: {
        name: "Chat · dash",
        mod: "board-view",
        props: { project: "dash", view: "chat", chat: "c_00000000000b" },
      },
    },
  ]);
});

test("a waiting chat opens, and End chat asks and ends the chat it asked about", async () => {
  const cx = new LiveCx();
  const sent: string[] = [];
  view.client.request = async (method, path) => {
    if (method === "GET") return view.inbox.data;
    sent.push(`${method} ${path}`);
    return {};
  };
  view.selected = 1;
  commands.length = 0;
  const line = ids().find((id) => id.startsWith("wait-") && id.endsWith("r_chat")) as string;
  click(line);
  expect(commands[0]?.args.props).toMatchObject({ chat: "c_00000000000a" });

  click("end-c_00000000000a");
  expect(text()).toContain("End “What is stuck”?");
  press("enter");
  expect(view.ending).toBeNull();
  expect(sent).toEqual([]);

  click("end-c_00000000000a");
  clickOn(draw(view), "confirm-chat", cx);
  expect(view.acting).toBe("r_chat");
  await cx.settle();
  expect(sent).toEqual(["POST /v1/chats/c_00000000000a/end"]);
  expect(view.done).toBe("Ended “What is stuck”.");
});

test("End chat's question goes with the chat: once it waits no more, nothing is asked", () => {
  view.selected = 1;
  click("end-c_00000000000a");
  const waiting = EXHAUSTED.waiting?.filter((w) => w.run !== "r_chat");
  view.inbox.data = { items: [ELEVATION, { ...EXHAUSTED, waiting } as InboxEntry, STOPPED] };
  draw(view);
  expect(view.ending).toBeNull();
});

test("Go to agent on a rested run's item attaches when the app doesn't show its terminal (§7.8)", async () => {
  const item = { ...STOPPED, rested: true } as InboxEntry;
  view.inbox.data = { items: [STOPPED] };
  expect(ids()).not.toContain(`agent-${STOPPED.id}`);
  view.inbox.data = { items: [item] };
  const run = { id: "r_3", ticket: "DASH-3", terminal: "gpu-box/t3", state: "stopped" };
  view.client.get = async () => ({ runs: [{ ...run, rested: true }] });
  commands.length = 0;
  const cx = new LiveCx();
  clickOn(draw(view), `agent-${item.id}`, cx);
  await Bun.sleep(0);
  expect(commands).toEqual([
    {
      name: "terminal.open",
      args: { argv: ["board", "attach", "DASH-3", "--run", "r_3"], place: "right" },
    },
  ]);
  expect(view.message).toBeNull();
});
