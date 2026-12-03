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
 */
import { type DraftTicket, extractAcceptanceCriteria, type Review } from "@herdr-board/core";
import type { Store } from "../../engine/index.ts";

export function seedHandler(store: Store): (request: Request) => Promise<Response> {
  return async (request) => {
    try {
      const url = new URL(request.url);
      const body = (await request.json()) as Record<string, unknown>;
      if (request.method === "POST" && url.pathname === "/review") {
        return Response.json(await seedReview(store, body as unknown as ReviewSeed));
      }
      if (request.method === "POST" && url.pathname === "/draft") {
        return Response.json(await seedDraft(store, body as unknown as DraftSeed));
      }
      return new Response("not found", { status: 404 });
    } catch (error) {
      return new Response(String(error), { status: 500 });
    }
  };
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
