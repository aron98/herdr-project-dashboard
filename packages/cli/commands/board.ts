/**
 * The commands that mirror the API (§13.3, §13.4): `project add` (the rest of
 * `project` is in `projects.ts`),
 * `ticket new | show | list | edit | move | accept`, `inbox`, `workflow show | validate`.
 * Each prints the API's answer with `--json`, and a short text otherwise.
 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  awaitsAcceptance,
  BUILTIN_PROFILES,
  CONFIG_DEFAULTS,
  type Health,
  inboxSubject,
  type ListedRun,
  loadWorkflow,
  type Project,
  permissionRequests,
  type Ticket,
  type Workflow,
  workflowFileProblems,
} from "@herdr-board/core";
import { historyText, type StatusChange } from "@herdr-board/core/ticket-dialog";
import type { InboxEntry } from "@herdr-board/engine";
import { loadGlobalConfig } from "@herdr-board/engine/main";
import { type ParsedArgs, parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";
import { projectDelete, projectPause, projectResume } from "./projects.ts";

export const PROJECT_USAGE = `Usage: board project add <slug> --name <name> --key-prefix <PREFIX> --repo <url>
                         [--base-branch <branch>] [--default-node <node>]
                         [--max-agents <n>]
       board project pause <slug> [--finish | --end]
       board project resume <slug>
       board project delete <slug> [--name <name>] [--close-pull-requests] [--dry-run]

pause: no run, review, rework, planning or schedule starts in the project
until you resume it. --finish lets its running agents finish, --end ends them
now; without either, board asks on a terminal, and lets them finish otherwise.

delete shows what the project holds (tickets, open runs, worktrees, work that
isn't merged, linked issues, open pull requests) and asks for its name, which
--name gives without a question. It ends its agents and chats, and removes its
worktrees and its folder in the data folder; the answer says how to put that
back. The clones, branches, issues and pull requests stay;
--close-pull-requests closes the open ones. --dry-run only shows.`;

export const TICKET_FIELDS_USAGE = `  --type <epic|story|task|bug>   --title <text>
  --body <text> | --body-file <path, or - for standard input>
  --parent <KEY>   --depends-on <KEY,…>   --label <label,…>
  --priority <1-4>   --risk <low|medium|high>   --agent <auto|never|…>
  --not-before <date>   --due <date>`;

export const TICKET_USAGE = `Usage: board ticket new <project> --title <text> [fields] [--status <todo state>]
       board ticket new [<project>] --discovered-from <KEY> --title <text> [fields]
                        [--reason <why it needs its permission sets>]
       board ticket show <KEY> [--runs] [--history]
       board ticket list <project> [--status <s,…>] [--type <t,…>] [--query <words>]
       board ticket edit <KEY> [fields] [--clear <field,…>] [--no-permission <set>]
       board ticket move <KEY> <state>
       board ticket accept <KEY>

Fields:
${TICKET_FIELDS_USAGE}
  --permission <set>   a permission set its runs ask for (repeatable; board permissions lists them)

--discovered-from is for an agent run (its BOARD_TOKEN): it reports a problem
found while working on <KEY>. The ticket starts in triage; a probable
duplicate of an open ticket is added to that ticket as a comment instead.

accept is for a ticket made of a GitHub issue that someone outside [sync]
people wrote: no agent reads or runs it until you accept it. Moving it does
so too; accept leaves it where it is.`;

export const INBOX_USAGE = `Usage: board inbox [--project <slug>]
       board inbox dismiss <id>`;

export const WORKFLOW_USAGE = `Usage: board workflow show <project>
       board workflow validate <project> [--file <workflow.toml>]

validate without --file checks the project's workflow as the engine loaded
it; with --file it checks that file as the project's workflow.toml.`;

export const FIELD_FLAGS = {
  type: "string",
  title: "string",
  body: "string",
  "body-file": "input",
  parent: "string",
  "depends-on": "list",
  label: "list",
  priority: "string",
  risk: "string",
  agent: "string",
  "not-before": "string",
  due: "string",
} as const;

/** The editable fields `--clear` can set to `null` (§13.3). */
export const CLEARABLE = ["parent", "depends_on", "labels", "risk", "not_before", "due"] as const;

interface TicketDetail {
  project: string;
  ticket: Ticket;
  entered_at: string | null;
}

/** A ticket as the list gives it: front matter without the body. */
interface TicketRow {
  key: string;
  status: string;
  type: string;
  priority?: number;
  title: string;
}

export async function projectCommand(
  argv: readonly string[],
  context: CliContext,
): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "pause") return projectPause(rest, context, PROJECT_USAGE);
  if (sub === "resume") return projectResume(rest, context, PROJECT_USAGE);
  if (sub === "delete") return projectDelete(rest, context, PROJECT_USAGE);
  if (sub !== "add") throw unknown("project", sub, PROJECT_USAGE);
  const args = parseArgs(rest, {
    name: "string",
    "key-prefix": "string",
    repo: "string",
    "base-branch": "string",
    "default-node": "string",
    "max-agents": "string",
  });
  const [slug] = positionals(args, ["the project's slug"], PROJECT_USAGE);
  const settings: Record<string, unknown> = {
    slug,
    name: required(args, "name", PROJECT_USAGE),
    key_prefix: required(args, "key-prefix", PROJECT_USAGE),
    repo: required(args, "repo", PROJECT_USAGE),
  };
  setString(settings, args, "base-branch", "base_branch");
  setString(settings, args, "default-node", "default_node");
  const maxAgents = args.strings.get("max-agents");
  if (maxAgents !== undefined) settings.max_agents = integer("--max-agents", maxAgents);
  const client = await EngineClient.connect(context);
  const { project } = await client.post<{ project: Project }>("/v1/projects", settings);
  print(context, { project }, [`Created project ${project.slug} (${project.key_prefix})`]);
  return 0;
}

export async function ticketCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "new") return ticketNew(rest, context);
  if (sub === "show") return ticketShow(rest, context);
  if (sub === "list") return ticketList(rest, context);
  if (sub === "edit") return ticketEdit(rest, context);
  if (sub === "move") return ticketMove(rest, context);
  if (sub === "accept") return ticketAccept(rest, context);
  throw unknown("ticket", sub, TICKET_USAGE);
}

async function ticketNew(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {
    ...FIELD_FLAGS,
    status: "string",
    "discovered-from": "string",
    permission: "list",
    reason: "string",
  });
  const from = args.strings.get("discovered-from");
  // A discovered ticket's project is that of the ticket it was found from.
  const [given] =
    from !== undefined && args.positionals.length === 0
      ? [undefined]
      : positionals(args, ["the project"], TICKET_USAGE);
  const fields = await ticketFields(args, context);
  if (fields.title === undefined) throw new UsageError(`--title is required\n\n${TICKET_USAGE}`);
  fields.type ??= "task";
  setString(fields, args, "status", "status");
  if (from !== undefined) fields.discovered_from = from;
  const reason = args.strings.get("reason");
  if (reason !== undefined && from === undefined) {
    throw new UsageError("--reason goes with --discovered-from: why the agent asks for the sets");
  }
  const sets = args.lists.get("permission");
  if (reason !== undefined && sets === undefined) {
    throw new UsageError("--reason says why the ticket needs its --permission sets; give them");
  }
  if (sets !== undefined) {
    fields.permissions = sets.map((set) => (reason === undefined ? set : { set, reason }));
  }
  const client = await EngineClient.connect(context);
  const project =
    given ??
    (await client.get<TicketDetail>(`/v1/tickets/${encodeURIComponent(from as string)}`)).project;
  const detail = await client.post<TicketDetail & { duplicate?: boolean }>(
    `/v1/projects/${encodeURIComponent(project)}/tickets`,
    fields,
  );
  print(context, detail, [
    detail.duplicate
      ? `${detail.ticket.key} has the same title; added as a comment to it`
      : `Created ${detail.ticket.key} in ${detail.ticket.status}`,
  ]);
  return 0;
}

async function ticketShow(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { runs: "boolean", history: "boolean" });
  const [key] = positionals(args, ["the ticket's key"], TICKET_USAGE);
  const client = await EngineClient.connect(context);
  const path = `/v1/tickets/${encodeURIComponent(key as string)}`;
  const detail = await client.get<TicketDetail>(path);
  const runs = args.booleans.has("runs")
    ? (await client.get<{ runs: ListedRun[] }>(`${path}/runs`)).runs
    : undefined;
  const history = args.booleans.has("history")
    ? (await client.get<{ history: StatusChange[] }>(`${path}/history`)).history
    : undefined;
  print(context, { ...detail, ...(runs ? { runs } : {}), ...(history ? { history } : {}) }, [
    ...showTicket(detail),
    ...(runs ? ["", "Runs:", ...showRuns(runs)] : []),
    ...(history ? ["", "History:", ...showHistory(history)] : []),
  ]);
  return 0;
}

/** A ticket's runs, oldest first, each with what became of it. */
function showRuns(runs: readonly ListedRun[]): string[] {
  if (runs.length === 0) return ["  none"];
  return runs.flatMap((r) => {
    const about = [r.kind, r.state, `on ${r.node}`, r.account].filter(Boolean).join(", ");
    const more = [r.summary, r.error].filter((l) => l !== undefined).map((l) => `    ${l}`);
    return [`  ${r.id}  ${r.started_at}  ${about}`, ...more];
  });
}

function showHistory(history: readonly StatusChange[]): string[] {
  if (history.length === 0) return ["  none"];
  return history.map((change) => {
    const { what, who, when } = historyText(change);
    return `  ${when}  ${what}  by ${who}`;
  });
}

function showTicket(detail: TicketDetail): string[] {
  const t = detail.ticket;
  const lines = [`${t.key}  ${t.title}`];
  const facts: [string, unknown][] = [
    ["project", detail.project],
    ["status", t.status],
    ["type", t.type],
    ["priority", t.priority],
    ["risk", t.risk],
    ["agent", t.agent],
    ["parent", t.parent],
    ["depends on", t.depends_on?.join(", ")],
    ["labels", t.labels?.join(", ")],
    [
      "permissions",
      permissionRequests(t)
        .map((r) => r.set)
        .join(", "),
    ],
    [
      "from outside",
      awaitsAcceptance(t)
        ? `waits for you: read it, then move it or run board ticket accept ${t.key}`
        : t.from_outside,
    ],
    ["not before", t.not_before],
    ["due", t.due],
    ["created", t.created],
    ["updated", t.updated],
    ["in state since", detail.entered_at],
  ];
  for (const [name, value] of facts) {
    if (value !== undefined && value !== null && value !== "") lines.push(`${name}: ${value}`);
  }
  if (t.body.trim() !== "") lines.push("", t.body.replace(/\n+$/, ""));
  return lines;
}

async function ticketList(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { status: "list", type: "list", query: "string" });
  const [project] = positionals(args, ["the project"], TICKET_USAGE);
  const query = new URLSearchParams();
  const status = args.lists.get("status");
  if (status) query.set("status", status.join(","));
  const type = args.lists.get("type");
  if (type) query.set("type", type.join(","));
  const q = args.strings.get("query");
  if (q !== undefined) query.set("q", q);
  const search = query.size > 0 ? `?${query}` : "";
  const client = await EngineClient.connect(context);
  const result = await client.get<{ tickets: TicketRow[] }>(
    `/v1/projects/${encodeURIComponent(project as string)}/tickets${search}`,
  );
  const rows = result.tickets.map((t) => [
    t.key,
    t.status,
    t.type,
    String(t.priority ?? ""),
    t.title,
  ]);
  print(
    context,
    result,
    rows.length === 0 ? ["No tickets"] : table(["KEY", "STATUS", "TYPE", "PRIO", "TITLE"], rows),
  );
  return 0;
}

async function ticketEdit(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {
    ...FIELD_FLAGS,
    clear: "list",
    permission: "list",
    "no-permission": "list",
  });
  const [key] = positionals(args, ["the ticket's key"], TICKET_USAGE);
  const fields = await ticketFields(args, context);
  for (const name of args.lists.get("clear") ?? []) {
    const field = name.replaceAll("-", "_");
    if (!(CLEARABLE as readonly string[]).includes(field)) {
      throw new UsageError(`--clear takes ${CLEARABLE.join(", ")}; not ${name}`);
    }
    if (field in fields) throw new UsageError(`${name} is both set and cleared`);
    fields[field] = null;
  }
  const added = args.lists.get("permission") ?? [];
  const dropped = args.lists.get("no-permission") ?? [];
  const both = added.filter((set) => dropped.includes(set));
  if (both.length > 0) throw new UsageError(`${both.join(", ")} is both asked for and dropped`);
  if (Object.keys(fields).length === 0 && added.length + dropped.length === 0) {
    throw new UsageError(`nothing to change\n\n${TICKET_USAGE}`);
  }
  const client = await EngineClient.connect(context);
  // Added to and dropped from the ticket's sets as they are when the engine
  // writes it, so a request made meanwhile stays; the engine keeps who asked
  // for each set it already had (§7.12).
  if (added.length > 0) fields.permissions_add = added;
  if (dropped.length > 0) fields.permissions_remove = dropped;
  const detail = await client.patch<TicketDetail>(
    `/v1/tickets/${encodeURIComponent(key as string)}`,
    fields,
  );
  print(context, detail, [`Updated ${detail.ticket.key}`]);
  return 0;
}

async function ticketMove(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {});
  const [key, to] = positionals(args, ["the ticket's key", "the state"], TICKET_USAGE);
  const client = await EngineClient.connect(context);
  const before = await client.get<TicketDetail>(`/v1/tickets/${encodeURIComponent(key as string)}`);
  const detail = await client.post<TicketDetail & { warnings?: { message: string }[] }>(
    `/v1/tickets/${encodeURIComponent(key as string)}/transition`,
    { to },
  );
  print(context, detail, [
    `${detail.ticket.key}: ${before.ticket.status} → ${detail.ticket.status}`,
    ...(detail.warnings ?? []).map((w) => `! ${w.message}`),
  ]);
  return 0;
}

async function ticketAccept(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {});
  const [key] = positionals(args, ["the ticket's key"], TICKET_USAGE);
  const client = await EngineClient.connect(context);
  const detail = await client.post<TicketDetail>(
    `/v1/tickets/${encodeURIComponent(key as string)}/accept`,
    {},
  );
  print(context, detail, [`Accepted ${detail.ticket.key} (${detail.ticket.status})`]);
  return 0;
}

/** The editable ticket fields given on the command line (§13.3). */
export async function ticketFields(
  args: ParsedArgs,
  context: CliContext,
): Promise<Record<string, unknown>> {
  const fields: Record<string, unknown> = {};
  setString(fields, args, "type", "type");
  setString(fields, args, "title", "title");
  setString(fields, args, "parent", "parent");
  setString(fields, args, "risk", "risk");
  setString(fields, args, "agent", "agent");
  setString(fields, args, "not-before", "not_before");
  setString(fields, args, "due", "due");
  const body = args.strings.get("body");
  const bodyFile = args.strings.get("body-file");
  if (body !== undefined && bodyFile !== undefined) {
    throw new UsageError("give --body or --body-file, not both");
  }
  if (body !== undefined) fields.body = body;
  if (bodyFile !== undefined) fields.body = await readBodyFile(bodyFile, context);
  const dependsOn = args.lists.get("depends-on");
  if (dependsOn !== undefined) fields.depends_on = dependsOn;
  const labels = args.lists.get("label");
  if (labels !== undefined) fields.labels = labels;
  const priority = args.strings.get("priority");
  if (priority !== undefined) fields.priority = integer("--priority", priority);
  return fields;
}

/** `--body-file`: a file from the folder the command ran in, or `-` for standard input. */
async function readBodyFile(path: string, context: CliContext): Promise<string> {
  try {
    return path === "-"
      ? await (context.stdin ?? (() => Bun.stdin.text()))()
      : await readFile(resolve(context.cwd, path), "utf8");
  } catch (error) {
    const what = path === "-" ? "standard input" : path;
    throw new CliError(`can't read ${what}: ${error instanceof Error ? error.message : error}`);
  }
}

export async function inboxCommand(argv: readonly string[], context: CliContext): Promise<number> {
  if (argv[0] === "dismiss") {
    const args = parseArgs(argv.slice(1), {});
    const [id] = positionals(args, ["the item's id"], INBOX_USAGE);
    const client = await EngineClient.connect(context);
    const result = await client.post<{ id: string; dismissed_at: string }>(
      `/v1/inbox/${encodeURIComponent(id as string)}/dismiss`,
    );
    print(context, result, [`Dismissed ${result.id}`]);
    return 0;
  }
  const args = parseArgs(argv, { project: "string" });
  positionals(args, [], INBOX_USAGE);
  const project = args.strings.get("project");
  const client = await EngineClient.connect(context);
  const result = await client.get<{ items: InboxEntry[] }>(
    `/v1/inbox${project === undefined ? "" : `?project=${encodeURIComponent(project)}`}`,
  );
  // An item without a title (an update, a planning run) says why it is here.
  const rows = result.items.map((i) => [
    i.kind,
    inboxSubject(i),
    // A draft's id is what `board draft show` takes (§9.3).
    `${i.draft != null ? `${i.draft}: ` : ""}${i.title ?? i.reason ?? ""}`
      .replace(/\s+/g, " ")
      .trim(),
    i.id,
  ]);
  print(
    context,
    result,
    rows.length === 0 ? ["Inbox is empty"] : table(["KIND", "TICKET", "TITLE", "ID"], rows),
  );
  return 0;
}

export async function workflowCommand(
  argv: readonly string[],
  context: CliContext,
): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "show") {
    const args = parseArgs(rest, {});
    const [slug] = positionals(args, ["the project"], WORKFLOW_USAGE);
    const client = await EngineClient.connect(context);
    const result = await client.get<{ workflow: Workflow; customised: boolean; global: boolean }>(
      `/v1/projects/${encodeURIComponent(slug as string)}/workflow`,
    );
    print(context, result, showWorkflow(slug as string, result));
    return 0;
  }
  if (sub === "validate") return workflowValidate(parseArgs(rest, { file: "path" }), context);
  throw unknown("workflow", sub, WORKFLOW_USAGE);
}

function showWorkflow(
  slug: string,
  view: { workflow: Workflow; customised: boolean; global: boolean },
): string[] {
  const source = view.customised
    ? "the project's workflow.toml"
    : view.global
      ? "the global workflow.toml"
      : "the default workflow";
  const lines = [`Workflow of ${slug} (from ${source})`, "", "States:"];
  lines.push(
    ...table(
      ["ID", "NAME", "CATEGORY", "ON ENTER"],
      view.workflow.states.map((s) => [
        s.id,
        s.name,
        s.category,
        (s.on_enter ?? [])
          .map((e) => ("profile" in e ? `${e.effect}(${e.profile})` : e.effect))
          .join(", "),
      ]),
    ).map((l) => `  ${l}`),
  );
  lines.push("", "Transitions:");
  lines.push(
    ...table(
      ["FROM", "TO", "ACTOR", "GUARDS"],
      view.workflow.transitions.map((t) => [
        t.from,
        t.to,
        t.actor.join(", "),
        (t.guards ?? []).join(", "),
      ]),
    ).map((l) => `  ${l}`),
  );
  return lines;
}

/**
 * Without `--file`: the engine's view. A project whose workflow is invalid
 * on disk keeps its last valid one, or isn't loaded; either way health lists
 * the problem. With `--file`: the file as the project's `workflow.toml`, with
 * the global `workflow.toml` and the profiles of this machine's config.
 */
async function workflowValidate(args: ParsedArgs, context: CliContext): Promise<number> {
  const [slug] = positionals(args, ["the project"], WORKFLOW_USAGE);
  const file = args.strings.get("file");
  const problems: string[] = [];
  if (file !== undefined) {
    const text = await readFile(file, "utf8").catch((error: unknown) => {
      throw new CliError(`can't read ${file}: ${error instanceof Error ? error.message : error}`);
    });
    const global = await loadGlobalConfig(context.configDir);
    const globalWorkflow = await readFile(join(context.configDir, "workflow.toml"), "utf8").catch(
      () => null,
    );
    let projectAgents: string[] = [];
    let prMode = CONFIG_DEFAULTS.integrate.mode === "pr";
    try {
      const client = await EngineClient.connect(context);
      const { project } = await client.get<{ project: Project }>(
        `/v1/projects/${encodeURIComponent(slug as string)}`,
      );
      projectAgents = Object.keys(project.agents ?? {});
      prMode = (project.integrate?.mode ?? CONFIG_DEFAULTS.integrate.mode) === "pr";
    } catch {
      // Without the engine, only the global profiles count, and the default mode.
    }
    const result = loadWorkflow({
      global: globalWorkflow,
      project: text,
      profiles: [...BUILTIN_PROFILES, ...Object.keys(global.agents ?? {}), ...projectAgents],
      prMode,
    });
    if (!result.ok) {
      for (const p of result.problems) {
        problems.push(`${p.source}${p.path ? ` ${p.path}` : ""}: ${p.message}`);
      }
    }
  } else {
    const client = await EngineClient.connect(context);
    const health = await client.get<Health>("/v1/health");
    problems.push(...workflowFileProblems(slug as string, health.problems.invalid_files));
    if (problems.length === 0) {
      // A project that isn't loaded and has no problem doesn't exist: a 404.
      await client.get(`/v1/projects/${encodeURIComponent(slug as string)}/workflow`);
    }
  }
  const valid = problems.length === 0;
  print(
    context,
    { project: slug, valid, problems },
    valid
      ? [`The workflow of ${slug} is valid`]
      : [`The workflow of ${slug} is invalid:`, ...problems.map((p) => `  - ${p}`)],
  );
  return valid ? 0 : 1;
}

export function print(context: CliContext, json: unknown, lines: readonly string[]): void {
  if (context.json) context.out(JSON.stringify(json));
  else for (const line of lines) context.out(line);
}

/** Rows as aligned columns; the last column isn't padded. */
export function table(header: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const all = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)));
  return all.map((r) =>
    r
      .map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
      .join("  ")
      .trimEnd(),
  );
}

function required(args: ParsedArgs, flag: string, usage: string): string {
  const value = args.strings.get(flag);
  if (value === undefined) throw new UsageError(`--${flag} is required\n\n${usage}`);
  return value;
}

export function setString(
  target: Record<string, unknown>,
  args: ParsedArgs,
  flag: string,
  field: string,
): void {
  const value = args.strings.get(flag);
  if (value !== undefined) target[field] = value;
}

function integer(flag: string, value: string): number {
  if (!/^-?\d+$/.test(value)) throw new UsageError(`${flag} takes a whole number, not ${value}`);
  return Number(value);
}

export function unknown(command: string, sub: string | undefined, usage: string): UsageError {
  return new UsageError(
    sub === undefined ? usage : `unknown command ${command} ${sub}\n\n${usage}`,
  );
}
