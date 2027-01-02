/**
 * The e2e server's seed endpoint: writes into the store what only agents
 * make, so the web board's tests can show and act on it. Test-only; the
 * engine has nothing like it.
 *
 * - `POST /review` `{ project, key, verdict? }`: moves the ticket to
 *   `human_review` and stores a review round of it (§5.4) that checks each
 *   of its acceptance criteria and has a finding per severity it names.
 * - `POST /draft` `{ project, id, tickets }`: stores a planning run's
 *   draft (§9.1).
 * - `POST /run` `{ project, key, state, kind?, status?, terminal?, rested?, permissions? }`: moves
 *   the ticket to `status` (`in_progress` by default) and stores a run of
 *   it of that `kind` (`implement` by default) in that state (`starting`,
 *   `stopped`, `failed`, `blocked`, `working`), on `self`, with a terminal
 *   the fake runtime doesn't have (so ending its agent finds it gone), or
 *   none with `terminal: null` (a run still starting, or whose start
 *   failed), and the permission sets it was granted. Answers with the run.
 * - `POST /pr` `{ project, key, record, fixes? }`: stores the ticket's pull
 *   request as the engine last saw it (`runtime/prs.json`, §8.5) and
 *   `fixes` fix requests from it (failing checks named by `fixes`).
 * - `POST /chat` `{ chat, act, … }`: what a project chat's agent does (`chats.ts`).
 * - `POST /repo` `{ name, issues? }`: a repository of the person's on the
 *   fake GitHub, with these issues.
 * - `POST /issue` `{ name, number, title?, body?, addLabels? }`: the person
 *   changes an issue there.
 * - `POST /sync-pass` `{ project, down? }`: a pass of the project's issue
 *   sync that polls (§14.6), GitHub failing for its repository while `down`.
 */
import {
  type DraftTicket,
  extractAcceptanceCriteria,
  type FixRequest,
  type PrRecord,
  type Review,
  type Run,
  type RunKind,
  type RunState,
} from "@herdr-board/core";
import type { FakeGitHub } from "../../../test/fake-github/github.ts";
import type { IssueEdit, IssueSeed } from "../../../test/fake-github/issues.ts";
import type { Store } from "../../engine/index.ts";
import type { SyncService } from "../../engine/sync/service.ts";

/** Whose repositories the fake GitHub has: the person, in `[sync] people` by default. */
export const SYNC_OWNER = "octo";

/** The issue sync and what it syncs with. */
interface SyncParts {
  github: FakeGitHub;
  sync: SyncService;
  /** Repositories (by name) GitHub fails for. */
  down: Set<string>;
}

export function seedHandler(
  store: Store,
  parts: SyncParts,
  chat: (body: Record<string, unknown>) => Promise<unknown>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    try {
      const url = new URL(request.url);
      const body = (await request.json()) as Record<string, unknown>;
      if (request.method === "POST" && url.pathname === "/review") {
        return Response.json(await seedReview(store, body as unknown as ReviewSeed));
      }
      if (request.method === "POST" && url.pathname === "/run") {
        return Response.json(await seedRun(store, body as unknown as RunSeed));
      }
      if (request.method === "POST" && url.pathname === "/pr") {
        return Response.json(await seedPr(store, body as unknown as PrSeed));
      }
      if (request.method === "POST" && url.pathname === "/draft") {
        return Response.json(await seedDraft(store, body as unknown as DraftSeed));
      }
      if (request.method === "POST" && url.pathname === "/chat") {
        return Response.json(await chat(body));
      }
      if (request.method === "POST" && url.pathname === "/repo") {
        return Response.json(seedRepo(parts, body as unknown as RepoSeed));
      }
      if (request.method === "POST" && url.pathname === "/issue") {
        const { name, number, ...change } = body as unknown as IssueEdit & {
          name: string;
          number: number;
        };
        const repo = parts.github.knownRepo(`${SYNC_OWNER}/${name}`);
        parts.github.issues.edit(repo, number, SYNC_OWNER, change);
        return Response.json({});
      }
      if (request.method === "POST" && url.pathname === "/sync-pass") {
        const { project, down } = body as unknown as { project: string; down?: boolean };
        if (down === true) parts.down.add(project);
        else parts.down.delete(project);
        await parts.sync.pass(project, { poll: true });
        return Response.json({});
      }
      return new Response("not found", { status: 404 });
    } catch (error) {
      return new Response(String(error), { status: 500 });
    }
  };
}

interface RepoSeed {
  name: string;
  issues?: IssueSeed[];
}

function seedRepo({ github }: SyncParts, seed: RepoSeed): { issues: number[] } {
  const fullName = `${SYNC_OWNER}/${seed.name}`;
  github.repo(fullName);
  return { issues: (seed.issues ?? []).map((issue) => github.issue(fullName, issue).number) };
}

interface PrSeed {
  project: string;
  key: string;
  record: PrRecord;
  /** Fix requests to store, each the failing checks' names (none: a conflict). */
  fixes?: string[][];
}

async function seedPr(store: Store, seed: PrSeed): Promise<{ fixes: FixRequest[] }> {
  await store.prs.update(seed.project, seed.key, () => seed.record);
  const fixes: FixRequest[] = [];
  for (const checks of seed.fixes ?? []) {
    fixes.push(
      await store.addFixRequest(
        seed.project,
        seed.key,
        (number) => ({
          ticket: seed.key,
          number,
          reason: checks.length > 0 ? "checks" : "conflict",
          pr: seed.record.url ?? "https://github.com/example/dash/pull/1",
          head: `board/${seed.key}@9e8d7b6${number}`,
          base: "main@3f2c1a0",
          checks: checks.map((name) => ({
            name,
            conclusion: "failure",
            url: `https://ci.example/${name}`,
          })),
          at: new Date().toISOString(),
        }),
        "system",
      ),
    );
  }
  return { fixes };
}

interface ReviewSeed {
  project: string;
  key: string;
  verdict?: "pass" | "reject";
}

async function seedReview(store: Store, seed: ReviewSeed): Promise<Review> {
  const ticket = await store.updateTicket(
    seed.project,
    seed.key,
    (t) => ({ ...t, status: "human_review" }),
    "system",
  );
  const criteria = extractAcceptanceCriteria(ticket.body) ?? [];
  const verdict = seed.verdict ?? "pass";
  return store.addReview(
    seed.project,
    seed.key,
    (round) => ({
      ticket: seed.key,
      round,
      run: `r_e2e_review_${round}`,
      profile: "reviewer",
      base: "main@3f2c1a0",
      head: `board/${seed.key}@9e8d7b6`,
      verdict,
      risk: "low",
      criteria: criteria.map((c) => ({
        text: c.text,
        met: verdict === "pass",
        evidence: "Covered by `pulse.test.ts`",
      })),
      findings:
        verdict === "pass"
          ? [{ severity: "nit", title: "A name could be clearer", file: "src/a.ts", line: 3 }]
          : [
              {
                severity: "major",
                title: "Off by one",
                file: "src/a.ts",
                line: 12,
                detail: "The loop stops **one short**. <b>not bold</b>",
              },
            ],
      submitted: new Date().toISOString(),
    }),
    "system",
  );
}

interface DraftSeed {
  project: string;
  id: string;
  prompt?: string;
  tickets: DraftTicket[];
}

async function seedDraft(store: Store, seed: DraftSeed) {
  return store.createDraft(
    {
      id: seed.id,
      project: seed.project,
      run: `r_e2e_plan_${seed.id}`,
      prompt: seed.prompt ?? "Break the pulse drawer down",
      created: new Date().toISOString(),
      tickets: seed.tickets,
    },
    "system",
  );
}

interface RunSeed {
  project: string;
  key: string;
  state: RunState;
  kind?: RunKind;
  status?: string;
  /** `null`: the run has no terminal (still starting, or its start failed). */
  terminal?: null;
  /** Only the stop grace ended it: its agent rests in its terminal (§7.8). */
  rested?: true;
  /** The permission sets it was granted (§7.12). */
  permissions?: Run["permissions"];
}

let seededRuns = 0;

async function seedRun(store: Store, seed: RunSeed): Promise<Run> {
  await store.updateTicket(
    seed.project,
    seed.key,
    (t) => ({ ...t, status: seed.status ?? "in_progress" }),
    "system",
  );
  const id = `r_e2e_seed${++seededRuns}_${seed.key.toLowerCase()}`;
  const now = new Date().toISOString();
  const over = seed.state === "stopped" || seed.state === "failed";
  return store.writeRun({
    id,
    kind: seed.kind ?? "implement",
    project: seed.project,
    ticket: seed.key,
    profile: seed.kind === "review" ? "reviewer" : "implementer",
    node: "self",
    terminal: seed.terminal === null ? null : `self/${id}`,
    worktree: `/tmp/e2e/${seed.key}`,
    branch: `board/${seed.key}`,
    state: seed.state,
    ...(seed.state === "failed" && { error: "the agent exited" }),
    ...(seed.rested && { rested: seed.rested }),
    ...(seed.permissions && { permissions: seed.permissions }),
    started_at: now,
    ended_at: over ? now : null,
  });
}
