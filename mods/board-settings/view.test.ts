/**
 * The settings view drawn in the fake app (`mods/fake-app.ts`): the Accounts
 * page (§3.1, §7.11), every page with every setting, and what `herdr-app
 * check` draws of them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  app,
  click,
  descendants,
  draw,
  FakeCx,
  type FakeElement,
  having,
  installFakeApp,
  resetApp,
  textOf,
} from "../fake-app.js";
import { SETTINGS } from "./lib/contract.js";
import { GLOBAL_PAGES, LINKED_REPO, type SettingInfo, settingKinds } from "./settings.js";

installFakeApp();

const SCHEMA = SETTINGS as unknown as SettingInfo[];
const UNTIL = "2999-01-01T00:00:00Z";

interface SettingsMod {
  init(props: unknown, cx: FakeCx): void;
  render(): unknown;
  page: { kind: string; slug?: string };
  schema: { data: { settings: readonly SettingInfo[] } };
  settings: { data: { settings: Record<string, unknown> } };
  accounts: { data: unknown; error: { message: string } | null };
  editors: Record<string, { draft: Record<string, unknown> }>;
  clearing: string | null;
  query: string;
  fileState(key: string): { problems: { field: string; message: string }[] };
  /** Whether a project's Advanced part is open. */
  advanced: boolean;
}

let view: SettingsMod;

/** The view as `herdr-app check` opens it, with its sample answers. */
async function open(): Promise<void> {
  const path = `${import.meta.dir}/main.js`;
  const { default: Settings } = await import(path);
  view = new Settings();
  app.checking = true;
  view.init({}, new FakeCx());
}

/** The same answers in a live window: the whole schema, one page at a time. */
function live(): void {
  app.checking = false;
  view.schema.data = { settings: SCHEMA };
  view.query = "";
}

const PAGES = [...GLOBAL_PAGES.map((p) => ({ kind: p.kind })), { kind: "project", slug: "check" }];

function drawPage(page: { kind: string; slug?: string }): FakeElement {
  view.page = page;
  const [content] = having(draw(view), "id", "settings-page");
  return content as FakeElement;
}

beforeEach(async () => {
  resetApp();
  await open();
});
afterEach(resetApp);

describe("the Accounts page", () => {
  const account = (name: string, more: object = {}) => ({
    name,
    provider: "anthropic",
    kind: "subscription",
    harness: "claude",
    family: "anthropic",
    running: [],
    mark: null,
    ...more,
  });
  const card = (page: FakeElement, name: string) =>
    having(page, "id", `account-${name}`)[0] as FakeElement;

  beforeEach(() => {
    live();
    const { draft } = view.editors.global as { draft: Record<string, unknown> };
    const { check } = draft.accounts as Record<string, unknown>;
    draft.accounts = { company: check, personal: check, fresh: check };
    draft.pool = { order: ["company", "personal", "fresh"] };
    view.accounts.data = {
      accounts: [
        account("company", {
          running: ["r_1", "r_2"],
          mark: { until: UNTIL, reason: "weekly", run: "r_0", message: "Limit reached" },
        }),
        account("personal"),
      ],
    };
  });

  test("each account: what it is, its runs, and its mark with Clear, or that it is available", () => {
    const page = drawPage({ kind: "accounts" });
    const company = textOf(card(page, "company"));
    expect(company).toContain("anthropic · subscription · claude · family anthropic · 2 runs");
    expect(company).toMatch(/⏸ out until .+: weekly limit, seen by run r_0/);
    expect(company).toContain("Clear");
    expect(company).not.toContain("available");
    const personal = textOf(card(page, "personal"));
    expect(personal).toContain("no runs");
    expect(personal).toContain("available");
    expect(having(page, "id", "clear-account-personal")).toEqual([]);
    // Added and not saved yet: the engine doesn't know it.
    expect(textOf(card(page, "fresh"))).toContain("not saved yet");
    expect(textOf(page)).toContain("Models by tier");
  });

  test("Clear is under way for one account at a time", () => {
    click(drawPage({ kind: "accounts" }), "clear-account-company");
    expect(view.clearing).toBe("company");
    const page = drawPage({ kind: "accounts" });
    expect(textOf(card(page, "company"))).toContain("Clearing…");
    expect(() => click(page, "clear-account-company")).toThrow("nothing to click");
  });

  test("without a pool it says so; what is wrong with it shows", () => {
    const draft = (view.editors.global as { draft: Record<string, unknown> }).draft;
    for (const table of ["accounts", "pool", "tiers"]) delete draft[table];
    view.accounts.data = { accounts: [], problem: "accounts.json can't be read" };
    const text = textOf(drawPage({ kind: "accounts" }));
    expect(text).toContain("No accounts: every agent uses the login of its worker.");
    expect(text).toContain("accounts.json can't be read");
    expect(text).not.toContain("Models by tier");
  });
});

/** The settings whose names are drawn, as their tooltips give them, names in tables left out. */
function settingsDrawn(root: FakeElement): Set<string> {
  const paths = descendants(root).flatMap((el) =>
    el.calls
      .filter((c) => c.name === "tooltip")
      .flatMap((c) => /^(\S+): takes effect /.exec(String(c.args[0]))?.[1] ?? []),
  );
  return new Set(
    paths.map((path) =>
      path.replace(
        /^((?:agents|nodes|accounts)|permissions(?=\.\w+\.)|tiers\.\w+)\.[^.]+/,
        "$1.<name>",
      ),
    ),
  );
}

test("the pages draw every setting of the schema that has a field", () => {
  live();
  view.advanced = true;
  const drawn = new Set(PAGES.flatMap((page) => [...settingsDrawn(drawPage(page))]));
  // `<table>.<name>` stands for the whole entry: its card.
  const fields = SCHEMA.map((info) => info.setting).filter(
    (s) => !s.endsWith("<name>") && s !== LINKED_REPO,
  );
  expect(fields.filter((s) => !drawn.has(s))).toEqual([]);
});

test("every setting stands with its name, its key and its explanation", () => {
  live();
  view.advanced = true;
  const text = PAGES.map((page) => textOf(drawPage(page))).join("\n");
  const names = text.split("\n");
  const lines = new Set(names);
  // A clone's name says on which node it is.
  const missing = SCHEMA.filter((i) => !i.setting.endsWith("<name>") && i.setting !== LINKED_REPO)
    .filter(
      (i) =>
        !names.some((l) => l === i.name || l.startsWith(`${i.name} on `)) ||
        !lines.has(i.help ?? "-"),
    )
    .map((i) => i.setting);
  expect(missing).toEqual([]);
  // A list entry's own name isn't in the schema; every other key is drawn as it is in the file.
  const keys = SCHEMA.map((i) => i.setting).filter((s) => !s.includes("<name>"));
  expect(keys.filter((s) => s !== LINKED_REPO && !lines.has(s))).toEqual([]);
});

test("a project's Advanced part is closed until it is opened, or has a problem", () => {
  live();
  view.fileState("project:check").problems = [];
  const project = { kind: "project", slug: "check" };
  const cleanup = (page: FakeElement) => textOf(page).includes("cleanup.terminals");
  expect(textOf(drawPage(project))).toContain("▸ Advanced");
  expect(cleanup(drawPage(project))).toBe(false);
  click(drawPage(project), "advanced");
  expect(cleanup(drawPage(project))).toBe(true);
  click(drawPage(project), "advanced");
  expect(cleanup(drawPage(project))).toBe(false);
  view.fileState("project:check").problems = [
    { field: "cleanup.terminals", message: "must be a duration" },
  ];
  expect(cleanup(drawPage(project))).toBe(true);
});

describe("the search", () => {
  const found = (query: string) => {
    view.query = query;
    return textOf(drawPage({ kind: "accounts" }));
  };

  test("finds a setting of any page by its name, its explanation and its key", () => {
    live();
    const info = SCHEMA.find((i) => i.setting === "max_agents") as SettingInfo;
    for (const query of [info.name as string, info.help as string, "max_agents"]) {
      expect(found(query)).toContain("max_agents");
    }
    expect(found("max_agents")).not.toContain("default_node");
  });

  test("says that nothing matches, and Clear search brings the page back", () => {
    live();
    expect(found("zzzz")).toContain("No setting matches “zzzz”.");
    click(drawPage({ kind: "accounts" }), "clear-search");
    expect(view.query).toBe("");
    expect(textOf(drawPage({ kind: "accounts" }))).toContain("Accounts");
  });
});

describe("`herdr-app check`, which draws every page in one go", () => {
  const kindsOf = (settings: readonly SettingInfo[]) =>
    new Set(settings.flatMap((i) => [i.type, `${i.file} ${i.editable} ${i.elevated}`]));

  test("goes through every page and every kind of setting", () => {
    const root = draw(view);
    const text = textOf(root);
    for (const { title } of GLOBAL_PAGES) expect(text.split("\n")).toContain(title);
    expect(text).toContain("Project · Check");
    expect(kindsOf(settingKinds(SCHEMA))).toEqual(kindsOf(SCHEMA));
    const drawn = settingsDrawn(root);
    const fields = settingKinds(SCHEMA)
      .map((info) => info.setting)
      .filter((s) => !s.endsWith("<name>"));
    expect(fields.filter((s) => !drawn.has(s))).toEqual([]);
    // Beside the New project page's fields: the search field, the one being typed into,
    // the new node's name, and the link form's people.
    const inputs = (el: FakeElement) => descendants(el).filter((d) => d.kind === "Input").length;
    live();
    expect(inputs(root)).toBe(inputs(drawPage({ kind: "new-project" })) + 4);
  });

  test("draws little more than the largest page alone, since the app stops a long draw", () => {
    const check = descendants(draw(view)).length;
    live();
    const pages = PAGES.map((page) => descendants(drawPage(page)).length);
    // It draws the issue sync both linked and not, and a search; a page has only one of them.
    expect(check).toBeLessThan(1.6 * Math.max(...pages));
  });
});
