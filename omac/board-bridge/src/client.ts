/**
 * The `board` commands inside the sandbox (spec §7.9): `submit`,
 * `review submit`, `ticket new`, `draft submit`, `ticket show` and
 * `permissions request`, and a project chat's `chat reply` and reads (§9.3),
 * with the same arguments as the `board` CLI (§13.4). They call the sidecar
 * through omac's facade (`OMAC_BOARD_BRIDGE_BASE`, `OMAC_FACADE_TOKEN`), never the
 * engine, and hold no board token: the sidecar adds the run's.
 */
import { readFile } from "node:fs/promises";
import {
  MAY_BE_DONE,
  neverSent,
  type TryResult,
  type UpdatingTimes,
  UpdatingWait,
} from "./updating.ts";

export const USAGE = `Usage: board [--json] <command> …   (board-bridge, inside an omac sandbox)

Commands:
  submit <KEY> --summary "<one line>"         Finish an implementation run
  review submit <KEY> --file review.json      Submit a review
  draft submit --file draft.json              Submit a planning run's draft, or
                                              a chat's proposal
  ticket new [<project>] --discovered-from <KEY> --title <text> [fields]
                                              Report a problem found on the way
  ticket show <KEY> [--runs] [--history]      Read a ticket; its runs and history
                                              only in a project chat
  permissions request <set>… --reason "<why>"
                                              Ask for permission sets for your
                                              ticket; ends an implementation run

In a project chat only:
  chat reply "<text>" | --file <path>         Answer the person
  ticket list <project> [--status <s,…>] [--type <t,…>] [--query <words>]
  inbox --project <project>                   What waits for the person
  draft show <id>                             Read a draft
  workflow show <project>                     The states and transitions
  schedule list <project>                     The recurring tickets
  schedule show <project> <id>

Fields for ticket new:
  --type <epic|story|task|bug>   --body <text> | --body-file <path>
  --parent <KEY>   --depends-on <KEY,…>   --label <label,…>
  --priority <1-4>   --risk <low|medium|high>
  --permission <set,…>   --reason <why it needs them>

Only these commands work in the sandbox; the engine gets them through the
board-bridge omac skill.`;

export interface ClientContext {
  env: Record<string, string | undefined>;
  out: (text: string) => void;
  err: (text: string) => void;
  fetch?: typeof fetch;
  readFile?: (path: string) => Promise<string>;
  /** How long an engine that is updating is waited for (`updating.ts`). */
  updating?: UpdatingTimes;
}

/** A command that failed: the message, and the exit code (2 for usage). */
export class ClientError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "ClientError";
  }
}

type FlagKind = "string" | "list" | "boolean";

interface Args {
  positionals: string[];
  flags: Map<string, string>;
  lists: Map<string, string[]>;
}

function usage(message: string): ClientError {
  return new ClientError(`${message}\n\n${USAGE}`, 2);
}

/** `--name value` and `--name=value`; `--` ends the flags; unknown flags are refused. */
export function parseArgs(argv: readonly string[], spec: Readonly<Record<string, FlagKind>>): Args {
  const args: Args = { positionals: [], flags: new Map(), lists: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") {
      args.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      args.positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--") ? arg.slice(2, eq === -1 ? undefined : eq) : "";
    const kind = spec[name];
    if (kind === undefined) throw usage(`unknown option ${eq === -1 ? arg : arg.slice(0, eq)}`);
    if (kind === "boolean") {
      if (eq !== -1) throw usage(`--${name} takes no value`);
      args.flags.set(name, "");
      continue;
    }
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined) throw usage(`--${name} needs a value`);
    if (kind === "string") {
      if (args.flags.has(name)) throw usage(`--${name} is given twice`);
      args.flags.set(name, value);
    } else {
      const items = value
        .split(",")
        .map((v) => v.trim())
        .filter((v) => v !== "");
      args.lists.set(name, [...(args.lists.get(name) ?? []), ...items]);
    }
  }
  return args;
}

function positionals(args: Args, min: number, max: number, what: string): string[] {
  if (args.positionals.length < min) throw usage(`missing ${what}`);
  if (args.positionals.length > max) {
    throw usage(`unexpected argument ${args.positionals[max]}`);
  }
  return args.positionals;
}

/** A client of the sidecar, through omac's facade. */
export class BridgeClient {
  constructor(
    readonly base: string,
    private readonly facadeToken: string | undefined,
    private readonly fetcher: typeof fetch = fetch,
    private readonly times: UpdatingTimes = {},
    private readonly note: (text: string) => void = () => {},
  ) {}

  static fromEnv(context: ClientContext): BridgeClient {
    const base = context.env.OMAC_BOARD_BRIDGE_BASE;
    if (!base) {
      throw new ClientError(
        "OMAC_BOARD_BRIDGE_BASE is not set: this board command works only inside an omac " +
          "sandbox with the board-bridge skill",
      );
    }
    return new BridgeClient(
      base.replace(/\/+$/, ""),
      context.env.OMAC_FACADE_TOKEN,
      context.fetch ?? fetch,
      context.updating,
      context.err,
    );
  }

  /**
   * Calls the sidecar, again and again while the engine is updating (§4.6).
   * This side waits, not the sidecar: a request held open for minutes would
   * have to outlast the facade between them.
   */
  async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const updating = new UpdatingWait(this.times);
    let noted = false;
    for (;;) {
      try {
        return await this.once<T>(method, path, body);
      } catch (error) {
        const result = tryResult(error);
        if (result === "updating" && !noted) {
          noted = true;
          this.note("The board engine is updating; waiting until it takes this…");
        }
        if (!(await updating.again(result))) throw error;
      }
    }
  }

  private async once<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.facadeToken) headers["x-omac-facade-token"] = this.facadeToken;
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    let text: string;
    try {
      response = await this.fetcher(`${this.base}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      text = await response.text();
    } catch (error) {
      const doubt = method === "GET" || neverSent(error) ? "" : `; ${MAY_BE_DONE}`;
      throw new ClientError(
        `can't reach board-bridge at ${this.base}: ${error instanceof Error ? error.message : error}${doubt}`,
      );
    }
    let json: unknown;
    try {
      json = text === "" ? {} : JSON.parse(text);
    } catch {
      const reason = response.headers.get("x-omac-reason");
      throw new ClientError(
        `board-bridge answered ${response.status}${reason ? ` (${reason})` : ""} with no JSON`,
      );
    }
    if (response.ok) return json as T;
    const error = (json as { error?: { code?: unknown; message?: unknown } }).error;
    const message =
      typeof error?.message === "string"
        ? error.message
        : `board-bridge answered ${response.status}`;
    throw new ClientError(
      typeof error?.code === "string" ? `${message} (${error.code})` : message,
      1,
      json,
    );
  }
}

/** What a failed call says about the engine, from the sidecar's error code. */
function tryResult(error: unknown): TryResult {
  if (!(error instanceof ClientError)) return "answered";
  const code = (error.body as { error?: { code?: unknown } } | undefined)?.error?.code;
  if (code === "updating") return "updating";
  return code === "engine_unreachable" ? "unreachable" : "answered";
}

interface TicketDetail {
  project: string;
  ticket: { key: string; title: string; status: string; body?: string } & Record<string, unknown>;
}

/** Runs one in-sandbox `board` command; resolves with the exit code. */
export async function runClient(argv: readonly string[], context: ClientContext): Promise<number> {
  const json = argv.includes("--json");
  const help = argv.includes("--help") || argv.includes("-h");
  const rest = argv.filter((a) => a !== "--json" && a !== "--help" && a !== "-h");
  if (help || rest.length === 0) {
    context.out(USAGE);
    return 0;
  }
  const print = (answer: unknown, lines: string[]) =>
    context.out(json ? JSON.stringify(answer) : lines.join("\n"));
  try {
    const [command, sub, ...args] = rest;
    if (command === "submit") return await submit(rest.slice(1), context, print);
    if (command === "review" && sub === "submit") return await reviewSubmit(args, context, print);
    if (command === "draft" && sub === "submit") return await draftSubmit(args, context, print);
    if (command === "ticket" && sub === "new") return await ticketNew(args, context, print);
    if (command === "ticket" && sub === "show") return await ticketShow(args, context, print);
    if (command === "chat" && sub === "reply") return await chatReply(args, context, print);
    if (command === "ticket" && sub === "list") return await ticketList(args, context, print);
    if (command === "draft" && sub === "show") return await draftShow(args, context, print);
    if (command === "workflow" && sub === "show") return await workflowShow(args, context, print);
    if (command === "schedule" && sub === "list") return await scheduleList(args, context, print);
    if (command === "schedule" && sub === "show") return await scheduleShow(args, context, print);
    if (command === "inbox") return await inbox(rest.slice(1), context, print);
    if (command === "permissions" && sub === "request") {
      return await permissionsRequest(args, context, print);
    }
    throw usage(`board ${rest.slice(0, 2).join(" ")} isn't available in the sandbox`);
  } catch (error) {
    if (!(error instanceof ClientError)) throw error;
    if (json && error.body !== undefined) context.out(JSON.stringify(error.body));
    else context.err(`board: ${error.message}`);
    return error.exitCode;
  }
}

type Print = (answer: unknown, lines: string[]) => void;

async function submit(argv: readonly string[], context: ClientContext, print: Print) {
  const args = parseArgs(argv, { summary: "string" });
  const [key] = positionals(args, 1, 1, "the ticket's key");
  const summary = args.flags.get("summary");
  if (summary === undefined || summary.trim() === "") throw usage("--summary is required");
  const answer = await BridgeClient.fromEnv(context).call<{
    ticket: { key: string; status: string };
    commits: number;
  }>("POST", `/v1/tickets/${encodeURIComponent(key as string)}/submit`, { summary });
  const { ticket, commits } = answer;
  print(answer, [
    `Submitted ${ticket.key}: now ${ticket.status} (${commits} commit${commits === 1 ? "" : "s"})`,
  ]);
  return 0;
}

async function readJsonFile(path: string, context: ClientContext): Promise<unknown> {
  const read = context.readFile ?? ((p: string) => readFile(p, "utf8"));
  let text: string;
  try {
    text = await read(path);
  } catch (error) {
    throw new ClientError(`can't read ${path}: ${error instanceof Error ? error.message : error}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ClientError(`${path} is not JSON: ${error instanceof Error ? error.message : error}`);
  }
}

async function reviewSubmit(argv: readonly string[], context: ClientContext, print: Print) {
  const args = parseArgs(argv, { file: "string" });
  const [key] = positionals(args, 1, 1, "the ticket's key");
  const file = args.flags.get("file");
  if (file === undefined) throw usage("--file is required");
  const review = await readJsonFile(file, context);
  const answer = await BridgeClient.fromEnv(context).call<{
    ticket?: { key: string; status: string };
  }>("POST", `/v1/tickets/${encodeURIComponent(key as string)}/reviews`, review);
  print(answer, [
    answer.ticket
      ? `Review of ${answer.ticket.key} submitted: now ${answer.ticket.status}`
      : `Review of ${key} submitted`,
  ]);
  return 0;
}

async function draftSubmit(argv: readonly string[], context: ClientContext, print: Print) {
  const args = parseArgs(argv, { file: "string" });
  positionals(args, 0, 0, "");
  const file = args.flags.get("file");
  if (file === undefined) throw usage("--file is required");
  const draft = await readJsonFile(file, context);
  const client = BridgeClient.fromEnv(context);
  // The engine knows the planning run from the token the sidecar adds.
  const answer = await client.call<{ draft?: { id: string } }>("POST", "/v1/drafts", draft);
  print(answer, [answer.draft ? `Draft ${answer.draft.id} submitted` : "Draft submitted"]);
  return 0;
}

const TICKET_NEW_FLAGS = {
  "discovered-from": "string",
  type: "string",
  title: "string",
  body: "string",
  "body-file": "string",
  parent: "string",
  "depends-on": "list",
  label: "list",
  priority: "string",
  risk: "string",
  permission: "list",
  reason: "string",
} as const;

async function ticketNew(argv: readonly string[], context: ClientContext, print: Print) {
  const args = parseArgs(argv, TICKET_NEW_FLAGS);
  const [given] = positionals(args, 0, 1, "the project");
  const from = args.flags.get("discovered-from");
  if (from === undefined) {
    throw usage("--discovered-from <KEY> is required: an agent run creates discovered tickets");
  }
  const title = args.flags.get("title");
  if (title === undefined || title.trim() === "") throw usage("--title is required");
  const fields: Record<string, unknown> = {
    type: args.flags.get("type") ?? "task",
    title,
    discovered_from: from,
  };
  for (const [flag, field] of [
    ["parent", "parent"],
    ["risk", "risk"],
  ] as const) {
    const value = args.flags.get(flag);
    if (value !== undefined) fields[field] = value;
  }
  const body = args.flags.get("body");
  const bodyFile = args.flags.get("body-file");
  if (body !== undefined && bodyFile !== undefined) {
    throw usage("give --body or --body-file, not both");
  }
  if (body !== undefined) fields.body = body;
  if (bodyFile !== undefined) {
    const read = context.readFile ?? ((p: string) => readFile(p, "utf8"));
    fields.body = await read(bodyFile).catch((error: unknown) => {
      throw new ClientError(
        `can't read ${bodyFile}: ${error instanceof Error ? error.message : error}`,
      );
    });
  }
  const dependsOn = args.lists.get("depends-on");
  if (dependsOn !== undefined) fields.depends_on = dependsOn;
  const labels = args.lists.get("label");
  if (labels !== undefined) fields.labels = labels;
  const sets = args.lists.get("permission");
  const reason = args.flags.get("reason");
  if (reason !== undefined && sets === undefined) {
    throw usage("--reason says why the ticket needs its --permission sets; give them");
  }
  if (sets !== undefined) {
    fields.permissions = sets.map((set) => (reason === undefined ? set : { set, reason }));
  }
  const priority = args.flags.get("priority");
  if (priority !== undefined) {
    if (!/^[0-9]+$/.test(priority)) throw usage(`--priority must be a number: ${priority}`);
    fields.priority = Number(priority);
  }
  const client = BridgeClient.fromEnv(context);
  // Without a project, the ticket it was discovered from names it.
  const project =
    given ??
    (await client.call<TicketDetail>("GET", `/v1/tickets/${encodeURIComponent(from)}`)).project;
  const answer = await client.call<TicketDetail & { duplicate?: boolean }>(
    "POST",
    `/v1/projects/${encodeURIComponent(project)}/tickets`,
    fields,
  );
  // A probable duplicate of an open ticket is added to it as a comment (§9.2).
  print(answer, [
    answer.duplicate
      ? `${answer.ticket.key} has the same title; added as a comment to it: ${answer.ticket.title}`
      : `Created ${answer.ticket.key} (${answer.ticket.status}): ${answer.ticket.title}`,
  ]);
  return 0;
}

async function permissionsRequest(argv: readonly string[], context: ClientContext, print: Print) {
  const args = parseArgs(argv, { reason: "string" });
  const sets = args.positionals;
  if (sets.length === 0) throw usage("missing the permission set");
  const reason = args.flags.get("reason");
  if (reason === undefined || reason.trim() === "") throw usage("--reason is required");
  const key = context.env.BOARD_TICKET;
  if (key === undefined || key === "") {
    throw new ClientError("BOARD_TICKET isn't set: only a ticket's implementation run asks");
  }
  const answer = await BridgeClient.fromEnv(context).call<{
    granted: boolean;
    requested: string[];
  }>("POST", `/v1/tickets/${encodeURIComponent(key)}/permissions/request`, { sets, reason });
  print(answer, [
    answer.granted
      ? `This run has ${sets.join(", ")} already: go on.`
      : `Asked for ${answer.requested.join(", ")} for ${key}. This run is over: stop here. A new run continues your work once the ticket's sets are approved.`,
  ]);
  return 0;
}

async function ticketShow(argv: readonly string[], context: ClientContext, print: Print) {
  const args = parseArgs(argv, { runs: "boolean", history: "boolean" });
  const [key] = positionals(args, 1, 1, "the ticket's key");
  const client = BridgeClient.fromEnv(context);
  const path = `/v1/tickets/${encodeURIComponent(key as string)}`;
  const detail = await client.call<TicketDetail>("GET", path);
  const runs = args.flags.has("runs")
    ? (await client.call<{ runs: Fields[] }>("GET", `${path}/runs`)).runs
    : undefined;
  const history = args.flags.has("history")
    ? (await client.call<{ history: Fields[] }>("GET", `${path}/history`)).history
    : undefined;
  const t = detail.ticket;
  const lines = [`${t.key}  ${t.title}`, `project: ${detail.project}`];
  for (const name of ["status", "type", "priority", "risk", "parent", "labels", "depends_on"]) {
    const value = t[name];
    if (value === undefined || value === null || value === "") continue;
    lines.push(`${name.replace("_", " ")}: ${Array.isArray(value) ? value.join(", ") : value}`);
  }
  if (typeof t.body === "string" && t.body.trim() !== "") lines.push("", t.body.trimEnd());
  if (runs) {
    lines.push(
      "",
      "Runs:",
      ...rows(runs, ["id", "started_at", "kind", "state", "summary", "error"]),
    );
  }
  if (history) lines.push("", "History:", ...rows(history, ["at", "from", "to", "by"]));
  print({ ...detail, ...(runs ? { runs } : {}), ...(history ? { history } : {}) }, lines);
  return 0;
}

// ── A project chat's (§9.3) ───────────────────────────────────────────────────

type Fields = Record<string, unknown>;

/** One line per thing, its named fields two spaces apart; missing ones as `-`. */
function rows(things: readonly Fields[], names: readonly string[]): string[] {
  if (things.length === 0) return ["  none"];
  return things.map((thing) => {
    const cells = names.map((name) => {
      const value = thing[name];
      if (value === undefined || value === null || value === "") return "-";
      return (Array.isArray(value) ? value.join(", ") : String(value)).replace(/\s+/g, " ");
    });
    return `  ${cells.join("  ")}`;
  });
}

async function chatReply(argv: readonly string[], context: ClientContext, print: Print) {
  const args = parseArgs(argv, { file: "string" });
  const file = args.flags.get("file");
  const [given] = positionals(
    args,
    file === undefined ? 1 : 0,
    file === undefined ? 1 : 0,
    "the reply's text",
  );
  const chat = context.env.BOARD_CHAT;
  if (!chat) throw new ClientError("BOARD_CHAT isn't set: only a chat's own agent replies in it");
  let text = given as string;
  if (file !== undefined) {
    const read = context.readFile ?? ((p: string) => readFile(p, "utf8"));
    text = await read(file).catch((error: unknown) => {
      throw new ClientError(
        `can't read ${file}: ${error instanceof Error ? error.message : error}`,
      );
    });
  }
  if (text.trim() === "") throw usage("the reply is empty");
  const answer = await BridgeClient.fromEnv(context).call<{ message: { seq: number } }>(
    "POST",
    `/v1/chats/${encodeURIComponent(chat)}/replies`,
    { text },
  );
  print(answer, [`Replied (message ${answer.message.seq})`]);
  return 0;
}

async function ticketList(argv: readonly string[], context: ClientContext, print: Print) {
  const args = parseArgs(argv, { status: "list", type: "list", query: "string" });
  const [project] = positionals(args, 1, 1, "the project");
  const query = new URLSearchParams();
  for (const name of ["status", "type"]) {
    const values = args.lists.get(name);
    if (values) query.set(name, values.join(","));
  }
  const words = args.flags.get("query");
  if (words !== undefined) query.set("q", words);
  const answer = await BridgeClient.fromEnv(context).call<{ tickets: Fields[] }>(
    "GET",
    `/v1/projects/${encodeURIComponent(project as string)}/tickets${query.size > 0 ? `?${query}` : ""}`,
  );
  print(answer, rows(answer.tickets, ["key", "status", "type", "priority", "title"]));
  return 0;
}

async function inbox(argv: readonly string[], context: ClientContext, print: Print) {
  const args = parseArgs(argv, { project: "string" });
  positionals(args, 0, 0, "");
  const project = args.flags.get("project");
  if (project === undefined) throw usage("--project is required");
  const answer = await BridgeClient.fromEnv(context).call<{ items: Fields[] }>(
    "GET",
    `/v1/inbox?${new URLSearchParams({ project })}`,
  );
  // `draft` is the id `board draft show` takes.
  print(answer, rows(answer.items, ["kind", "ticket", "draft", "title", "reason"]));
  return 0;
}

async function draftShow(argv: readonly string[], context: ClientContext, print: Print) {
  const [id] = positionals(parseArgs(argv, {}), 1, 1, "the draft's id");
  const answer = await BridgeClient.fromEnv(context).call<{ draft: Fields }>(
    "GET",
    `/v1/drafts/${encodeURIComponent(id as string)}`,
  );
  print(answer, [JSON.stringify(answer.draft, null, 2)]);
  return 0;
}

async function workflowShow(argv: readonly string[], context: ClientContext, print: Print) {
  const [project] = positionals(parseArgs(argv, {}), 1, 1, "the project");
  const answer = await BridgeClient.fromEnv(context).call<{
    workflow: { states: Fields[]; transitions: Fields[] };
  }>("GET", `/v1/projects/${encodeURIComponent(project as string)}/workflow`);
  const { states, transitions } = answer.workflow;
  print(answer, [
    "States:",
    ...rows(states, ["id", "name", "category"]),
    "Transitions:",
    ...rows(transitions, ["from", "to", "actor"]),
  ]);
  return 0;
}

async function scheduleList(argv: readonly string[], context: ClientContext, print: Print) {
  const [project] = positionals(parseArgs(argv, {}), 1, 1, "the project");
  const answer = await BridgeClient.fromEnv(context).call<{ schedules: Fields[] }>(
    "GET",
    `/v1/projects/${encodeURIComponent(project as string)}/schedules`,
  );
  print(answer, rows(answer.schedules, ["id", "cron", "enabled", "next_run"]));
  return 0;
}

async function scheduleShow(argv: readonly string[], context: ClientContext, print: Print) {
  const [project, id] = positionals(parseArgs(argv, {}), 2, 2, "the project and the schedule's id");
  const answer = await BridgeClient.fromEnv(context).call<{ schedule: Fields }>(
    "GET",
    `/v1/projects/${encodeURIComponent(project as string)}/schedules/${encodeURIComponent(id as string)}`,
  );
  print(answer, [JSON.stringify(answer.schedule, null, 2)]);
  return 0;
}
