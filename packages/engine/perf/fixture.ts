/**
 * A generated data folder (§5.1) at the size of N1: 50 projects with 100
 * tickets each by default. The performance benchmark (`bench.ts`) runs the read
 * endpoints against it (N1, N5).
 *
 * The folder is deterministic: the same options give the same files. Each
 * project has epics, stories under them and tasks and bugs under the stories,
 * tickets in every state of the default workflow, dependencies on earlier
 * tickets (so never a cycle), reviews, a draft and a schedule; one project in
 * ten has its own workflow. `runtime/` holds runs for the tickets in progress
 * and in agent review, and a few inbox notices. The folder is committed to git
 * as one commit, like a data folder the engine has been running on.
 *
 * Usage: `bun packages/engine/perf/fixture.ts <dir> [--projects 50] [--tickets 5000]`
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { serialiseTicket, type Ticket, type TicketType } from "@herdr-board/core";

export interface FixtureOptions {
  /** Number of projects; default 50. */
  projects?: number;
  /** Number of tickets across all projects, shared out evenly; default 5,000. */
  tickets?: number;
  /** Seed of the pseudo-random choices; default 1. */
  seed?: number;
  /** Commit the folder to git, as the engine would have; default true. */
  git?: boolean;
}

export interface FixtureSummary {
  projects: number;
  tickets: number;
  /** Keys of every tenth ticket, for requests of one ticket. */
  sampleKeys: string[];
  slugs: string[];
}

/** The time the fixture is "now": every date in it is before this. */
export const FIXTURE_NOW = new Date("2026-12-01T12:00:00Z");

const STATES: ReadonlyArray<readonly [string, number]> = [
  ["triage", 3],
  ["todo", 20],
  ["refined", 12],
  ["in_progress", 6],
  ["agent_review", 3],
  ["human_review", 4],
  ["done", 45],
  ["cancelled", 7],
];
const CUSTOM_STATES = ["todo", "doing", "done"] as const;
const AREAS = ["api", "mods", "web", "cli", "store", "docs", "infra"] as const;
const WORDS = [
  "pulse",
  "drawer",
  "inbox",
  "badge",
  "board",
  "column",
  "review",
  "schedule",
  "token",
  "workflow",
  "search",
  "filter",
  "progress",
  "notice",
  "runner",
  "sandbox",
] as const;
const VERBS = ["Add", "Fix", "Show", "Rework", "Test", "Document", "Speed up", "Remove"] as const;

const CUSTOM_WORKFLOW = `[[states]]
id = "todo"
name = "To do"
category = "todo"

[[states]]
id = "doing"
name = "Doing"
category = "active"

[[states]]
id = "done"
name = "Done"
category = "done"

[[transitions]]
from = "todo"
to = "doing"
actor = ["human"]

[[transitions]]
from = "doing"
to = "done"
actor = ["human"]
`;

/** Writes the fixture into `dir` (created if missing; should be empty). */
export async function generateFixture(
  dir: string,
  options: FixtureOptions = {},
): Promise<FixtureSummary> {
  const projectCount = options.projects ?? 50;
  const ticketCount = options.tickets ?? 5000;
  if (projectCount < 1 || ticketCount < projectCount) {
    throw new Error("need at least one project and one ticket per project");
  }
  const random = mulberry32(options.seed ?? 1);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;

  const runs: object[] = [];
  const notices: object[] = [];
  const slugs: string[] = [];
  const sampleKeys: string[] = [];
  let written = 0;

  for (let p = 0; p < projectCount; p++) {
    const number = String(p + 1).padStart(2, "0");
    const slug = `project-${number}`;
    const prefix = `P${number}`;
    const custom = p % 10 === 9;
    slugs.push(slug);
    const root = join(dir, "projects", slug);
    await mkdir(join(root, "tickets"), { recursive: true });
    await writeFile(
      join(root, "project.toml"),
      `name = "Project ${number}"\nkey_prefix = "${prefix}"\nrepo = "git@example.com:example/${slug}.git"\n`,
    );
    if (custom) await writeFile(join(root, "workflow.toml"), CUSTOM_WORKFLOW);

    // Share the tickets out evenly; the first projects take the remainder.
    const count = Math.floor(ticketCount / projectCount) + (p < ticketCount % projectCount ? 1 : 0);
    const epics = Math.max(1, Math.round(count * 0.05));
    const stories = Math.max(0, Math.min(count - epics, Math.round(count * 0.2)));
    const storyKeys: string[] = [];
    const epicKeys: string[] = [];

    for (let n = 1; n <= count; n++) {
      const key = `${prefix}-${n}`;
      const type: TicketType =
        n <= epics ? "epic" : n <= epics + stories ? "story" : random() < 0.2 ? "bug" : "task";
      const parent =
        type === "epic"
          ? null
          : type === "story"
            ? pick(epicKeys)
            : storyKeys.length > 0
              ? pick(storyKeys)
              : pick(epicKeys);
      if (type === "epic") epicKeys.push(key);
      if (type === "story") storyKeys.push(key);

      const status = custom ? pick(CUSTOM_STATES) : weighted(STATES, random());
      const created = new Date(FIXTURE_NOW.getTime() - (count - n + 1) * 3_600_000 * 3);
      const updated = new Date(created.getTime() + Math.floor(random() * 3_600_000 * 2));
      const depends =
        n > epics + 1 && random() < 0.3
          ? [...new Set([`${prefix}-${1 + Math.floor(random() * (n - 1))}`])]
          : undefined;
      const area = pick(AREAS);
      const ticket: Ticket = {
        key,
        type,
        title: `${pick(VERBS)} the ${pick(WORDS)} ${pick(WORDS)} (${key})`,
        status,
        ...(parent ? { parent } : {}),
        ...(depends ? { depends_on: depends } : {}),
        labels: random() < 0.1 ? [`area:${area}`, "node:gpu-box"] : [`area:${area}`],
        priority: 1 + Math.floor(random() * 4),
        ...(random() < 0.1 ? { risk: pick(["low", "med", "high"] as const) } : {}),
        ...(random() < 0.05 ? { due: day(FIXTURE_NOW, Math.floor(random() * 20) - 5) } : {}),
        created: iso(created),
        updated: iso(updated),
        body: body(key, random() < 0.9, Math.floor(random() * 4) + 1),
      };
      await writeFile(join(root, "tickets", `${key}.md`), serialiseTicket(ticket));
      written++;
      if (n % 10 === 1) sampleKeys.push(key);

      if (custom) continue;
      if (status === "in_progress" || status === "agent_review") {
        const blocked = status === "in_progress" && random() < 0.2;
        runs.push({
          id: `r_${key}`,
          kind: status === "in_progress" ? "implement" : "review",
          project: slug,
          ticket: key,
          profile: status === "in_progress" ? "implementer" : "reviewer",
          node: "self",
          terminal: `self/${key}`,
          worktree: `/w/${key}`,
          branch: `board/${key}`,
          state: blocked ? "blocked" : "working",
          started_at: iso(updated),
          ended_at: null,
        });
      }
      if (status === "human_review") {
        await mkdir(join(root, "reviews", key), { recursive: true });
        await writeFile(
          join(root, "reviews", key, "round-1.json"),
          `${JSON.stringify(
            {
              ticket: key,
              round: 1,
              run: `r_review_${key}`,
              profile: "reviewer",
              base: "main@3f2c1a0",
              head: `board/${key}@9e8d7b6`,
              verdict: "pass",
              risk: "low",
              criteria: [{ text: "It works", met: true }],
              findings: [],
              submitted: iso(updated),
            },
            null,
            2,
          )}\n`,
        );
      }
      if (status === "done" && random() < 0.05) {
        notices.push({
          kind: "auto_done",
          project: slug,
          ticket: key,
          status: "done",
          since: iso(updated),
        });
      }
    }

    await mkdir(join(root, "schedules"), { recursive: true });
    await writeFile(
      join(root, "schedules", "weekly-deps.md"),
      `---\nid: weekly-deps\ncron: "0 6 * * 1"\ntimezone: Europe/Berlin\nspawn_into: ${custom ? "todo" : "refined"}\nenabled: true\ntemplate:\n  type: task\n  title: "Update dependencies ({{date}})"\n---\n## Description\n\nUpdate all direct dependencies.\n`,
    );
    await mkdir(join(root, "drafts"), { recursive: true });
    await writeFile(
      join(root, "drafts", "2026-11-29-breakdown.json"),
      `${JSON.stringify(
        {
          id: "2026-11-29-breakdown",
          project: slug,
          run: `r_plan_${slug}`,
          prompt: "Break down the next epic",
          created: "2026-11-29T16:00:00Z",
          tickets: [{ ref: "a", type: "task", title: "First step", body: "" }],
        },
        null,
        2,
      )}\n`,
    );
  }

  await mkdir(join(dir, "runtime"), { recursive: true });
  await writeFile(join(dir, ".gitignore"), "runtime/\n");
  await writeFile(
    join(dir, "runtime", "runs.jsonl"),
    runs.map((r) => `${JSON.stringify(r)}\n`).join(""),
  );
  await writeFile(
    join(dir, "runtime", "inbox.json"),
    `${JSON.stringify({ notices, dismissed: [] }, null, 2)}\n`,
  );
  if (options.git ?? true) await commitAll(dir);
  return { projects: projectCount, tickets: written, sampleKeys, slugs };
}

function body(key: string, criteria: boolean, items: number): string {
  const description = `## Description\n\nWork on ${key}. ${"Some more words about it. ".repeat(items * 2).trim()}\n`;
  if (!criteria) return description;
  const list = Array.from({ length: items }, (_, i) => `- [${i === 0 ? "x" : " "}] Point ${i + 1}`);
  return `${description}\n## Acceptance criteria\n\n${list.join("\n")}\n`;
}

async function commitAll(dir: string): Promise<void> {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "board-engine",
    GIT_AUTHOR_EMAIL: "board-engine@example.com",
    GIT_COMMITTER_NAME: "board-engine",
    GIT_COMMITTER_EMAIL: "board-engine@example.com",
    GIT_AUTHOR_DATE: iso(FIXTURE_NOW),
    GIT_COMMITTER_DATE: iso(FIXTURE_NOW),
  };
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "Generated fixture"],
  ]) {
    const result = Bun.spawnSync(["git", ...args], { cwd: dir, env, stderr: "pipe" });
    if (result.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
    }
  }
}

function weighted(choices: ReadonlyArray<readonly [string, number]>, r: number): string {
  const total = choices.reduce((sum, [, w]) => sum + w, 0);
  let at = r * total;
  for (const [value, w] of choices) {
    at -= w;
    if (at < 0) return value;
  }
  return choices[choices.length - 1]?.[0] ?? "todo";
}

/** A small seeded pseudo-random generator, so the fixture is the same on every run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function iso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function day(from: Date, offset: number): string {
  return new Date(from.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      projects: { type: "string" },
      tickets: { type: "string" },
      seed: { type: "string" },
    },
    allowPositionals: true,
  });
  const dir = positionals[0];
  if (!dir) {
    console.error("usage: bun packages/engine/perf/fixture.ts <dir> [--projects N] [--tickets N]");
    process.exit(2);
  }
  const summary = await generateFixture(dir, {
    ...(values.projects ? { projects: Number(values.projects) } : {}),
    ...(values.tickets ? { tickets: Number(values.tickets) } : {}),
    ...(values.seed ? { seed: Number(values.seed) } : {}),
  });
  console.log(`wrote ${summary.tickets} tickets in ${summary.projects} projects to ${dir}`);
}
