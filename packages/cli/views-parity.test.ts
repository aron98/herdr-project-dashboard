/**
 * Every `board` command that acts on the board has a counterpart in the web
 * board and in the mods (§13.4, D102). This lists every command of the CLI:
 * a new one fails here until it is in {@link COUNTERPARTS}, with the code of
 * both views that does it, or in {@link EXCEPTIONS}, with why it isn't, and
 * until the spec's tables have it too. That the counterparts work is the
 * web board's Playwright specs' and the mods' tests' to check.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type CommandHelp, HELP } from "./main.ts";

const ROOT = join(import.meta.dir, "../..");
const WEB = "packages/web/src/";
const MODS = "mods/";

/** Commands of which one form is for the views and the other isn't, told apart by an option. */
const FORMS: Readonly<Record<string, readonly string[]>> = {
  "ticket new": ["ticket new", "ticket new --discovered-from"],
  "workflow validate": ["workflow validate <project>", "workflow validate --file"],
};

/** Code of a view: a file and a piece of its text. */
type Code = readonly [file: string, text: string];
interface Counterpart {
  web: Code;
  mods: Code;
}

const scheduleEditor: Counterpart = {
  web: ["schedules.tsx", "scheduleRequest(project, sent, states)"],
  mods: ["board-view/schedules-panel.js", "scheduleRequest(slug, sent, this.states())"],
};
const scheduleList: Counterpart = {
  web: ["schedules.tsx", "schedulesPath(project),"],
  mods: ["board-view/schedules-panel.js", "schedulesPath(slug), {"],
};
const scheduleSwitch: Counterpart = {
  web: ["schedules.tsx", "{ enabled: schedule.enabled === false }"],
  mods: ["board-view/schedules-panel.js", "enabled: schedule.enabled === false"],
};
const runAction: Counterpart = {
  web: ["run-actions.tsx", "post(runActionPath(run, action))"],
  mods: ["board-ticket/main.js", '"POST", runActionPath(r.id, action)'],
};
const elevation: Counterpart = {
  web: ["elevation.tsx", "post(elevationPath(ticket, action), { sets })"],
  mods: ["board-inbox/main.js", '"POST", elevationPath(key, action), { sets }'],
};

const syncAction: Counterpart = {
  web: ["sync.tsx", "post(syncPath(project, action))"],
  mods: ["board-settings/sync-panel.js", '"POST", syncPath(slug, action)'],
};

const everythingsPause: Counterpart = {
  web: ["home.tsx", "<PauseControl project={null}"],
  mods: ["board-pulse/main.js", "new PauseControl(this.client, views, null,"],
};
const projectsPause: Counterpart = {
  web: ["board-page.tsx", "<PauseControl key={project} project={project}"],
  mods: ["board-view/main.js", "new PauseControl(this.client, views, this.slug,"],
};

/** What the person does in the views instead of each command. */
const COUNTERPARTS: Readonly<Record<string, Counterpart>> = {
  "project add": {
    web: ["new-project.tsx", "(PROJECTS_PATH, newProjectBody(text))"],
    mods: ["board-settings/new-project-panel.js", "PROJECTS_PATH, newProjectBody(this.text)"],
  },
  "project pause": projectsPause,
  "project resume": projectsPause,
  "project delete": {
    web: ["projects.tsx", '"DELETE", projectPath(project), removalBody(seen, typed, closing)'],
    mods: ["board-settings/delete-panel.js", '"DELETE", projectPath(slug), body'],
  },
  pause: everythingsPause,
  resume: everythingsPause,
  "ticket new": {
    web: ["new-ticket.tsx", "(newTicketPath(project), body)"],
    mods: ["board-ticket/main.js", "newTicketPath(creating.project)"],
  },
  "ticket show": {
    web: ["ticket.tsx", "useResource<TicketDetail>(ticketApiPath(ticketKey)"],
    mods: ["board-ticket/main.js", "this.key === null ? null : ticketPath(this.key)"],
  },
  "ticket list": {
    web: ["board-page.tsx", "parseFilter("],
    mods: ["board-view/main.js", "parseFilter(this.filterText, this.types)"],
  },
  "ticket edit": {
    web: ["ticket.tsx", 'send("PATCH", ticketApiPath(t.key), patch)'],
    mods: ["board-ticket/main.js", '"PATCH", ticketPath(key), patch'],
  },
  "ticket move": {
    web: ["board-page.tsx", '<MenuGroup label="Move to…">'],
    mods: ["board-view/main.js", "requestMove(this.client, key, action.to)"],
  },
  plan: {
    web: ["plan.tsx", "post(planPath(project), { prompt })"],
    mods: ["board-ticket/plan-panel.js", '"POST", planPath(project), { prompt }'],
  },
  "draft show": {
    web: ["draft.tsx", "useResource<{ draft: Draft }>(draftApiPath(id)"],
    mods: ["board-ticket/draft-panel.js", "client.resource(draftPath(id)"],
  },
  "draft accept": {
    web: ["draft.tsx", "acceptPath(s.id),"],
    mods: ["board-ticket/draft-panel.js", "acceptPath(this.id),"],
  },
  "draft discard": {
    web: ["draft.tsx", 'send("DELETE", draftApiPath(stored.id))'],
    mods: ["board-ticket/draft-panel.js", '"DELETE", draftPath(this.id)'],
  },
  chat: {
    web: ["chat.tsx", "sendRequest(chat, text)"],
    mods: ["board-view/chat-panel.js", "sendRequest(chat, text)"],
  },
  "chat list": {
    web: ["chat.tsx", "}>(chatsPath(project), revision,"],
    mods: ["board-view/chat-panel.js", "client.resource(slug === null ? null : chatsPath(slug)"],
  },
  "chat end": {
    web: ["chat.tsx", "setQuestion(endQuestion(chat))"],
    mods: ["board-view/chat-panel.js", "this.ask(endQuestion(chat)"],
  },
  "chat rename": {
    web: ["chat.tsx", "rename(renameRequest(chat, title))"],
    mods: ["board-view/chat-panel.js", "renameRequest(this.renaming, title)"],
  },
  "chat delete": {
    web: ["chat.tsx", "setQuestion(deleteQuestion(chat))"],
    mods: ["board-view/chat-panel.js", "this.ask(deleteQuestion(chat)"],
  },
  "schedule list": scheduleList,
  "schedule show": scheduleList,
  "schedule new": scheduleEditor,
  "schedule edit": scheduleEditor,
  "schedule enable": scheduleSwitch,
  "schedule disable": scheduleSwitch,
  "schedule delete": {
    web: ["schedules.tsx", 'send("DELETE", schedulePath(project, base))'],
    mods: ["board-view/schedules-panel.js", '"DELETE", schedulePath(slug, base)'],
  },
  inbox: { web: ["app.tsx", "/v1/inbox"], mods: ["board-inbox/inbox.js", '"/v1/inbox"'] },
  "inbox dismiss": {
    web: ["home.tsx", "post(dismissPath(id))"],
    mods: ["board-inbox/main.js", '"POST", dismissPath('],
  },
  "run restart": runAction,
  "run cancel": runAction,
  "run take-over": runAction,
  attach: {
    web: ["agent.tsx", "browserAttach"],
    mods: ["board-ticket/main.js", "takeAgentRoute(route)"],
  },
  accounts: {
    web: ["accounts.tsx", "useResource<AccountsView>("],
    mods: ["board-settings/main.js", "this.client.resource(ACCOUNTS_PATH"],
  },
  "accounts clear": {
    web: ["accounts.tsx", "post(clearAccountPath(name))"],
    mods: ["board-settings/main.js", '"POST", clearAccountPath(name)'],
  },
  permissions: {
    web: ["settings-page.tsx", '"/v1/permissions"'],
    mods: ["board-settings/main.js", "this.client.resource(PERMISSIONS_PATH"],
  },
  "permissions approve": elevation,
  "permissions refuse": elevation,
  "workflow show": {
    web: ["workflow-page.tsx", "useResource<WorkflowAnswer>(path"],
    mods: ["board-workflow/main.js", "workflowPath(this.slug)"],
  },
  "workflow validate <project>": {
    web: ["workflow-page.tsx", "workflowFileProblems(project,"],
    mods: ["board-workflow/main.js", "workflowFileProblems(this.slug,"],
  },
  "engine status": {
    web: ["settings-page.tsx", 'useResource<Health>("/v1/health"'],
    mods: ["board-settings/main.js", "this.client.resource(HEALTH_PATH"],
  },
  doctor: {
    web: ["settings-page.tsx", 'post("/v1/nodes/check")'],
    mods: ["board-settings/main.js", '"POST", NODES_CHECK_PATH'],
  },
  "sync status": {
    web: ["sync.tsx", "useResource<{ sync: SyncStatusView }>(syncPath(project),"],
    mods: ["board-settings/sync-panel.js", "slug === null ? null : syncPath(slug)"],
  },
  "sync link": {
    web: ["sync.tsx", 'syncPath(project, "link"), request.body'],
    mods: ["board-settings/sync-panel.js", '"POST", syncPath(slug, "link"), request.body'],
  },
  "sync now": syncAction,
  "sync unlink": syncAction,
  "sync resolve": {
    web: ["sync.tsx", "post(resolvePath(ticket), { field, take })"],
    mods: ["board-ticket/main.js", "{ path: resolvePath(key), body: { field, take } }"],
  },
  "ticket accept": {
    web: ["sync.tsx", "post(acceptPath(ticket))"],
    mods: ["board-ticket/main.js", "this.settle({ path: acceptPath(key) }"],
  },
};

const MACHINES = "works on machines, over SSH or here; the views reach only the engine";
const AGENTS = "for an agent's run, with its run token (§13.2)";
const APP = "changes the Herdr app's own files";

/** The commands the views don't have, and why (the spec's second table). */
const EXCEPTIONS: Readonly<Record<string, string>> = {
  init: "makes the engine the views need",
  setup: MACHINES,
  "engine start": "starts the engine the views need",
  "engine install": MACHINES,
  "engine move": MACHINES,
  "engine update": "restarts the engine the views need; they name the command (§4.6)",
  "nodes add": MACHINES,
  "nodes check": MACHINES,
  "nodes connect": MACHINES,
  "nodes setup": MACHINES,
  "token rotate": "a web session can't rotate the token, and a mod would have to write its file",
  "mods install": APP,
  "mods uninstall": APP,
  "workflow validate --file": "checks a local file the engine hasn't seen",
  "ticket new --discovered-from": AGENTS,
  submit: AGENTS,
  "review submit": AGENTS,
  "draft submit": AGENTS,
  "permissions request": AGENTS,
  "chat reply": AGENTS,
};

/** Commands whose counterparts (the spec's first table) come with another issue. */
const PENDING: Readonly<Record<string, string>> = {};

/** Every command of the CLI, as `ticket new`; one with {@link FORMS} once per form. */
function commandsOf(help: Readonly<Record<string, CommandHelp>>): string[] {
  return Object.entries(help).flatMap(([name, { subcommands, bare }]) => {
    const subs = Object.keys(subcommands ?? {}).map((sub) => `${name} ${sub}`);
    const all = subcommands === undefined || bare ? [name, ...subs] : subs;
    return all.flatMap((command) => FORMS[command] ?? [command]);
  });
}

/** The commands with no counterpart, no exception and no issue that brings one. */
function unaccounted(commands: readonly string[]): string[] {
  const known = { ...COUNTERPARTS, ...EXCEPTIONS, ...PENDING };
  return commands.filter((command) => !Object.hasOwn(known, command));
}

/** The commands a spec table's first column names; `/ show` after `board ticket new` is `ticket show`. */
function tableCommands(table: string): string[] {
  return table
    .split("\n")
    .filter((line) => line.startsWith("| `board "))
    .flatMap((line) => {
      let words: string[] = [];
      return [...(line.split("|")[1] ?? "").matchAll(/`([^`]+)`/g)].map(([, code = ""]) => {
        words = code.startsWith("board ")
          ? code.slice("board ".length).split(" ")
          : [...words.slice(0, -1), code];
        return words.join(" ");
      });
    });
}

/** The spec's two tables under "Every action in the views": with a counterpart, and without. */
function specTables(spec: string): { counterparts: string[]; exceptions: string[] } {
  const start = spec.indexOf("**Every action in the views (D102).**");
  const split = spec.indexOf("These have no counterpart in the views", start);
  const end = spec.indexOf("Every command of the list at the top of this section", split);
  expect([start, split, end].every((at) => at > 0)).toBe(true);
  return {
    counterparts: tableCommands(spec.slice(start, split)),
    exceptions: tableCommands(spec.slice(split, end)),
  };
}

const COMMANDS = commandsOf(HELP);
let tables: ReturnType<typeof specTables>;
beforeAll(async () => {
  tables = specTables(await readFile(join(ROOT, "docs/spec.md"), "utf8"));
});

describe("every CLI command in the views", () => {
  test("has a counterpart in both, or a reason not to", () => {
    expect(unaccounted(COMMANDS)).toEqual([]);
  });

  test("a new command without either fails", () => {
    const help = {
      ...HELP,
      ticket: { usage: "", subcommands: { archive: "" } },
      frob: { usage: "" },
    };
    expect(unaccounted(commandsOf(help))).toEqual(["ticket archive", "frob"]);
  });

  test("the lists name no command the CLI doesn't have, and none twice", () => {
    const listed = [COUNTERPARTS, EXCEPTIONS, PENDING].flatMap((list) => Object.keys(list));
    expect(listed.toSorted()).toEqual(COMMANDS.toSorted());
  });

  for (const [command, { web, mods }] of Object.entries(COUNTERPARTS)) {
    test(`board ${command}: both views do it`, async () => {
      const halves = [[WEB, web] as const, [MODS, mods] as const];
      for (const [dir, [file, text]] of halves) {
        const code = await readFile(join(ROOT, dir, file), "utf8");
        // However the formatter broke the line.
        const flat = (s: string) => s.replace(/\s+/g, "");
        expect({ file, has: flat(code).includes(flat(text)), text }).toEqual({
          file,
          has: true,
          text,
        });
      }
    });
  }

  test("the spec's tables say the same", () => {
    const views = [COUNTERPARTS, PENDING].flatMap((list) => Object.keys(list));
    expect(views.filter((command) => !tables.counterparts.includes(command))).toEqual([]);
    const without = Object.keys(EXCEPTIONS);
    expect(without.filter((command) => !tables.exceptions.includes(command))).toEqual([]);
    expect(tables.counterparts.filter((command) => tables.exceptions.includes(command))).toEqual(
      [],
    );
  });
});
