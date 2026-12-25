/**
 * The person's move of a ticket (§6.2, actor `human`), from the views and
 * the CLI or from GitHub (§14.3): checked by the workflow, and into a state
 * with an `integrate` effect only once the branch has integrated (§8.5).
 */
import { acceptedByMove, canTransition, type Project, type Ticket } from "@herdr-board/core";
import {
  hasEffect,
  integrateOptions,
  integrateTicket,
  integrationPlan,
  moveTurn,
  raiseIntegrationFailed,
} from "../dispatch/integrate.ts";
import { ticketCapacity } from "../dispatch/placement.ts";
import { followIntegration } from "../forge/pull-requests.ts";
import { Topology } from "../nodes/topology.ts";
import type { Author } from "../store/commits.ts";
import type { Store, WriteProblem } from "../store/store.ts";
import { transitionContext } from "../views/tickets.ts";
import { ApiError, notFound } from "./errors.ts";
import type { ApiContext } from "./server.ts";

/** What a move needs of the engine. */
export type MoveContext = Pick<ApiContext, "store"> &
  Partial<Pick<ApiContext, "capacity" | "nodes" | "runtime" | "github">>;

/** The integration's warning, if any (`push_base`, §8.5), as an answer's `warnings`. */
export interface Warned {
  warnings?: WriteProblem[];
}

/**
 * Moves a ticket to `to` as the person, written by `author`; throws a 409
 * `transition_rejected` with the reasons, or `integration_failed`. Resolves
 * with the ticket and the integration's warning, if any. The person's own move
 * on the board (`author` is `human`) accepts an outsider's issue (§14.7).
 */
export async function personMove(
  context: MoveContext,
  slug: string,
  key: string,
  to: string,
  author: Author,
  at: Date,
): Promise<{ ticket: Ticket } & Warned> {
  const { store } = context;
  const project = (): Project => {
    const p = store.project(slug);
    if (!p) throw notFound(`unknown project: ${slug}`, { project: slug });
    return p;
  };
  /** The person's move from `current`, or a 409 saying why not. */
  const checked = (current: Ticket): Ticket => {
    const p = project();
    const capacity =
      context.capacity?.(p, current) ??
      ticketCapacity(
        store,
        context.nodes?.topology ?? Topology.fromConfig(store.global),
        p,
        current,
      );
    const check = canTransition(
      current,
      to,
      { type: "human" },
      transitionContext(store, p, current, capacity, at),
    );
    if (!check.allowed) {
      throw new ApiError(
        409,
        "transition_rejected",
        `${current.key} can't move from ${current.status} to ${to}: ${check.reasons
          .map((r) => r.message)
          .join("; ")}`,
        { ticket: current.key, from: current.status, to, reasons: check.reasons },
      );
    }
    return { ...current, status: to, updated: at.toISOString() };
  };

  // A state with an `integrate` effect is entered once the branch has
  // integrated (§8.5); if it doesn't, the ticket stays where it is. The
  // merge and the move happen in the ticket's turn (§8.5).
  return moveTurn(slug, key, async () => {
    const p = project();
    const before = store.ticket(p.slug, key);
    let integrated: string | undefined;
    let warned: Warned = {};
    if (before && hasEffect(p.workflow, to, "integrate") && integrationPlan(store, p, before)) {
      checked(before);
      warned = await integrateFirst(context, store, p, before, at, false);
      integrated = before.status;
    }
    const moved = await store.updateTicket(
      slug,
      key,
      (current) => {
        const next =
          integrated === undefined
            ? checked(current)
            : afterIntegration(
                current,
                integrated,
                () => ({ ...current, status: to, updated: at.toISOString() }),
                checked,
              );
        // A move that comes from GitHub doesn't accept an outsider's issue (§14.7).
        return author === "human" ? acceptedByMove(next, project().workflow) : next;
      },
      author,
    );
    // Under merge and none a ticket passes through a state that
    // integrates at once; under pr it waits for its pull request (§6.4).
    const ticket = (await followIntegration(store, slug, key, at, context.runtime)) ?? moved;
    return { ticket, ...warned };
  });
}

/**
 * Integrates `before`'s branch ahead of the person's move or decision into
 * a state with an `integrate` effect (§8.5). Throws a 503 `unavailable`
 * without a node runtime, and a 409 `integration_failed` (raising the inbox
 * item) when the branch doesn't integrate. Resolves with what the answer
 * says besides the ticket: the integration's warning, if any (`push_base`).
 */
export async function integrateFirst(
  context: MoveContext,
  store: Store,
  project: Project,
  before: Ticket,
  at: Date,
  approval: boolean,
): Promise<Warned> {
  const options = integrateOptions(store, context.runtime, context.nodes?.topology, context.github);
  if (!options) {
    throw new ApiError(
      503,
      "unavailable",
      "the engine has no node runtime to integrate the branch",
    );
  }
  const outcome = await integrateTicket(options, store, project, before, { approval, now: at });
  if (outcome.ok) {
    return outcome.warning === undefined ? {} : { warnings: [{ message: outcome.warning }] };
  }
  const key = before.key;
  const stays = store.ticket(project.slug, key)?.status ?? before.status;
  await raiseIntegrationFailed(store, project.slug, key, stays, outcome.reason, at);
  throw new ApiError(409, "integration_failed", `${key} stays in ${stays}: ${outcome.reason}`, {
    ticket: key,
    status: stays,
    reason: outcome.reason,
  });
}

/**
 * The person's move once the branch has integrated (§8.5): the move was
 * checked before the merge, and the merge can't be taken back, so it
 * follows (`move`) as long as the ticket is still in the state it was moved
 * from (`from`), even if an edit changed a guard meanwhile. A ticket that
 * left that state meanwhile (a hand edit, a workflow change) is checked
 * again from where it is (`check`); a refusal says the branch was
 * integrated.
 */
export function afterIntegration(
  current: Ticket,
  from: string,
  move: () => Ticket,
  check: (current: Ticket) => Ticket,
): Ticket {
  if (current.status === from) return move();
  try {
    return check(current);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    throw new ApiError(
      error.status,
      error.code,
      `${current.key}'s branch was integrated, but the ticket moved from ${from} to ${current.status} meanwhile: ${error.message}`,
      error.details,
    );
  }
}
