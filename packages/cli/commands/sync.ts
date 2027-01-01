/**
 * `board sync …` (§13.4, §14): a project's issue sync. `status` prints each
 * linked project's sync, `link` links one to a GitHub repository's issues
 * (or answers what that would do, with `--dry-run`), `unlink` unlinks it,
 * `now` syncs it at once, and `resolve` settles a field changed on both
 * sides. `link` and `unlink` are the only `board` commands that write
 * settings (`[sync]`).
 */
import {
  confirmationWhy,
  type LinkWouldView,
  resolveDone,
  resolvePath,
  type SyncStatusView,
  syncPath,
  unlinkDone,
  wouldLines,
} from "@herdr-board/core/view-actions";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";
import { print, table, unknown } from "./board.ts";
import { terminalAsk } from "./mods.ts";

export const SYNC_USAGE = `Usage: board sync status [<project>]
       board sync link <project> [--repo <owner>/<name>] [--direction two_way|export]
                       [--status label|project|none] [--project <url>]
                       [--people <login,…>] [--no-comments] [--export-closed]
                       [--import open|all|none] [--into <state>] [--dry-run] [--yes]
       board sync unlink <project>
       board sync now <project> [--export <KEY,…>]
       board sync resolve <KEY> <field> --take board|github

link mirrors the project's tickets as the repository's issues and, two-way,
brings issues and their changes back (spec §14). It imports the repository's
issues into triage (--import, --into), then exports the tickets that have no
issue. --dry-run says what it would import, export, match and leave on GitHub,
and changes nothing.

now reads what changed on GitHub and writes the board's changes at once.
--export makes a new issue for a ticket whose issue was deleted or unlinked,
or for a closed one that never had any. resolve settles a field changed on
both sides (title, body, type, status, priority, risk or parent): --take board
writes the ticket's value to the issue, --take github the issue's to the
ticket.

--yes confirms what linking allows: the logins in people may change tickets
from GitHub, and a public repository makes the tickets public. Without it,
board asks on a terminal and refuses otherwise.`;

const LINK_FLAGS = {
  repo: "string",
  direction: "string",
  status: "string",
  project: "string",
  people: "list",
  "no-comments": "boolean",
  "export-closed": "boolean",
  import: "string",
  into: "string",
  "dry-run": "boolean",
  yes: "boolean",
} as const;

export async function syncCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "status") return syncStatus(rest, context);
  if (sub === "link") return syncLink(rest, context);
  if (sub === "unlink") return syncUnlink(rest, context);
  if (sub === "now") return syncNow(rest, context);
  if (sub === "resolve") return syncResolve(rest, context);
  throw unknown("sync", sub, SYNC_USAGE);
}

async function syncStatus(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {});
  if (args.positionals.length > 1) throw new UsageError(SYNC_USAGE);
  const client = await EngineClient.connect(context);
  const slugs =
    args.positionals.length === 1
      ? [args.positionals[0] as string]
      : (await client.get<{ projects: { slug: string }[] }>("/v1/projects")).projects.map(
          (p) => p.slug,
        );
  const all: { project: string; sync: SyncStatusView }[] = [];
  for (const slug of slugs) {
    const { sync } = await client.get<{ sync: SyncStatusView }>(syncPath(slug));
    if (sync.linked || args.positionals.length === 1) all.push({ project: slug, sync });
  }
  const lines =
    all.length === 0
      ? ["No project is linked to GitHub's issues."]
      : [
          ...table(
            ["PROJECT", "REPOSITORY", "STATE", "TICKETS", "CONFLICTS", "PROGRESS"],
            all.map(({ project, sync }) => [
              project,
              sync.settings?.repo ?? "-",
              sync.state,
              String(sync.tickets),
              String(sync.conflicts),
              sync.progress
                ? `${sync.progress.imported + sync.progress.exported}/${sync.progress.total}`
                : "-",
            ]),
          ),
          ...all.flatMap(({ project, sync }) => [
            ...(sync.error
              ? [`${project}: ${sync.error}${sync.retry_at ? ` (again at ${sync.retry_at})` : ""}`]
              : []),
            ...sync.refused.map(
              (r) =>
                `${project}: issues ${r.issues.map((n) => `#${n}`).join(", ")} match nothing: ${r.reason}`,
            ),
            ...(sync.invalid
              ? [`${project}: ${sync.invalid} ticket(s) wait: their files are invalid`]
              : []),
            ...(sync.missing ?? []).map(
              (m) =>
                `${project}: ${m.ticket} is linked to #${m.issue}, which the repository doesn't list (deleted or transferred?)`,
            ),
          ]),
        ];
  print(context, args.positionals.length === 1 ? all[0] : { projects: all }, lines);
  return 0;
}

async function syncLink(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, LINK_FLAGS);
  const [project] = positionals(args, ["the project"], SYNC_USAGE) as [string];
  const body: Record<string, unknown> = {};
  const strings = ["repo", "direction", "status", "project", "import", "into"] as const;
  for (const name of strings) {
    const value = args.strings.get(name);
    if (value !== undefined) body[name] = value;
  }
  const people = args.lists.get("people");
  if (people !== undefined) body.people = people;
  if (args.booleans.has("no-comments")) body.comments = false;
  if (args.booleans.has("export-closed")) body.export_closed = true;
  const client = await EngineClient.connect(context);

  if (args.booleans.has("dry-run")) {
    const { would } = await client.post<{ would: LinkWouldView }>(syncPath(project, "link"), {
      ...body,
      dry_run: true,
    });
    print(context, { would }, wouldLines(would));
    return 0;
  }

  let confirm: string[] = args.booleans.has("yes") ? ["sync.repo", "sync.people"] : [];
  for (;;) {
    try {
      const { sync } = await client.post<{ sync: SyncStatusView }>(syncPath(project, "link"), {
        ...body,
        confirm,
      });
      print(context, { sync }, [
        `Linking ${project} to ${sync.settings?.repo}: the first import and export are under way.`,
        `Follow them with: board sync status ${project}`,
      ]);
      return 0;
    } catch (error) {
      const asked = error instanceof CliError ? error.body?.error : undefined;
      const settings = asked?.details?.settings;
      if (asked?.code !== "confirmation_required" || !Array.isArray(settings)) throw error;
      const ask = context.ask ?? terminalAsk(context);
      const yes = await ask(`${confirmationWhy(asked)}. Link it?`);
      if (yes !== true) {
        throw new CliError(`not linked: ${confirmationWhy(asked)}; pass --yes to agree`);
      }
      confirm = [...new Set([...confirm, ...(settings as string[])])];
      // The very link that was asked about, whatever the project's own repository is by now.
      const { repo, people: named } = asked.details ?? {};
      if (typeof repo === "string") body.repo = repo;
      if (Array.isArray(named)) body.people = named;
    }
  }
}

async function syncUnlink(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {});
  const [project] = positionals(args, ["the project"], SYNC_USAGE) as [string];
  const client = await EngineClient.connect(context);
  const result = await client.post<{ sync: SyncStatusView }>(syncPath(project, "unlink"));
  print(context, result, [unlinkDone(project).text]);
  return 0;
}

async function syncNow(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { export: "list" });
  const [project] = positionals(args, ["the project"], SYNC_USAGE) as [string];
  const keys = args.lists.get("export");
  const client = await EngineClient.connect(context);
  const result = await client.post<{ sync: SyncStatusView }>(
    syncPath(project, "now"),
    keys !== undefined ? { export: keys } : {},
  );
  print(context, result, [
    `Syncing ${project} now. See how it went with: board sync status ${project}`,
  ]);
  return 0;
}

async function syncResolve(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { take: "string" });
  const [key, field] = positionals(args, ["the ticket", "the field"], SYNC_USAGE) as [
    string,
    string,
  ];
  const take = args.strings.get("take");
  if (take !== "board" && take !== "github") {
    throw new UsageError(`--take must be board or github\n\n${SYNC_USAGE}`);
  }
  const client = await EngineClient.connect(context);
  const result = await client.post(resolvePath(key), {
    field,
    take,
  });
  print(context, result, [resolveDone(key, field, take).text]);
  return 0;
}
