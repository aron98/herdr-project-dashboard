/**
 * Agent dispatch rules (§7.1–§7.5) as pure functions: which tickets are
 * ready, which node a run goes to, whether the limits allow another run, and
 * the `.board/ticket.md` (`TICKET_FILE`) a run reads. The engine gathers
 * the facts (tickets, runs, reachability) and does the I/O.
 */
import { humanCommentText, prFixText } from "../agents/prompts.ts";
import { ACCEPTANCE_WAIT, awaitsAcceptance } from "../discovery/index.ts";
import { dispatchOrder } from "../graph/index.ts";
import { isRunInProgress } from "../metrics/index.ts";
import { SELF_NODE } from "../model/config.ts";
import type { Review } from "../model/review.ts";
import type { Run, RunKind } from "../model/run.ts";
import { NEEDS_LABEL_PREFIX, NODE_LABEL_PREFIX, type Ticket } from "../model/ticket.ts";
import { withoutOutsideComments } from "../sync/comments.ts";
import { canTransition, type TransitionContext } from "../workflow/transitions.ts";

export * from "./going-on.ts";
export * from "./review.ts";
export * from "./tracking.ts";

// ── Eligibility (§7.1) and order (§7.2) ───────────────────────────────────────

/** What readiness needs to know besides the tickets and runs. */
export type ReadinessContext = Omit<
  TransitionContext,
  "capacity" | "statusOf" | "submission" | "review"
> & {
  /** A ticket's latest review round, for review guards; none when left out. */
  reviewOf?: ((key: string) => TransitionContext["review"]) | undefined;
  /**
   * Why a ticket's sets keep it from running (§7.1 rule 5, §7.12): a set
   * the config doesn't define, or one that needs the person's sign-off;
   * `undefined` when its sets allow it. Every ticket's sets allow it when
   * left out.
   */
  permissionWait?: ((ticket: Ticket) => string | undefined) | undefined;
};

export type Readiness =
  /** `to`: the `active` state the agent's transition leads to. */
  { ready: true; to: string } | { ready: false; reason: string };

/**
 * Whether `ticket` is ready for an implementation run (§7.1): a leaf ticket,
 * with a transition to an `active` state that allows the `agent` actor and
 * whose guards hold (except `capacity`), not `agent: never`, without an
 * unfinished run, not an outsider's issue the person hasn't accepted (§14.7),
 * and with every set it asks for pre-approved or granted. `tickets` are all of the project's tickets, `runs` at least
 * the ticket's.
 */
export function readiness(
  ticket: Ticket,
  tickets: readonly Ticket[],
  runs: readonly Pick<Run, "ticket" | "state">[],
  context: ReadinessContext,
): Readiness {
  return readinessIn(ticket, indexTickets(tickets, runs), context);
}

interface TicketIndex {
  byKey: Map<string, Ticket>;
  parents: Set<string>;
  busy: Set<string>;
}

function indexTickets(
  tickets: readonly Ticket[],
  runs: readonly Pick<Run, "ticket" | "state">[],
): TicketIndex {
  return {
    byKey: new Map(tickets.map((t) => [t.key, t])),
    parents: new Set(tickets.map((t) => t.parent).filter((p): p is string => p != null)),
    busy: new Set(
      runs.filter((r) => r.ticket !== null && isRunInProgress(r)).map((r) => r.ticket as string),
    ),
  };
}

function readinessIn(ticket: Ticket, index: TicketIndex, context: ReadinessContext): Readiness {
  if (index.parents.has(ticket.key)) return { ready: false, reason: "it has child tickets" };
  if (ticket.agent === "never") return { ready: false, reason: "it is set to agent: never" };
  if (index.busy.has(ticket.key)) return { ready: false, reason: "it has an unfinished run" };
  if (awaitsAcceptance(ticket)) return { ready: false, reason: ACCEPTANCE_WAIT };
  const sets = context.permissionWait?.(ticket);
  if (sets !== undefined) return { ready: false, reason: sets };
  const statusOf = (key: string) => index.byKey.get(key)?.status;
  const review = context.reviewOf?.(ticket.key);
  const reasons: string[] = [];
  for (const state of context.workflow.states) {
    if (state.category !== "active" || state.id === ticket.status) continue;
    const check = canTransition(
      ticket,
      state.id,
      { type: "agent", ticket: ticket.key },
      { ...context, statusOf, capacity: true, submission: null, review: review ?? null },
    );
    if (check.allowed) return { ready: true, to: state.id };
    for (const r of check.reasons) {
      if (r.code === "guard_failed" && !reasons.includes(r.message)) reasons.push(r.message);
    }
  }
  return {
    ready: false,
    reason:
      reasons.length > 0
        ? reasons.join("; ")
        : `no transition from ${ticket.status} to an active state for an agent`,
  };
}

/** A ready ticket and the state its run moves it to. */
export interface ReadyTicket {
  ticket: Ticket;
  to: string;
}

/**
 * The project's ready tickets in dispatch order (§7.2): priority, unblock
 * count, `due`, `created`, and never before a ticket they depend on.
 */
export function readyTickets(
  tickets: readonly Ticket[],
  runs: readonly Pick<Run, "ticket" | "state">[],
  context: ReadinessContext,
): ReadyTicket[] {
  const index = indexTickets(tickets, runs);
  const to = new Map<string, string>();
  for (const ticket of tickets) {
    const r = readinessIn(ticket, index, context);
    if (r.ready) to.set(ticket.key, r.to);
  }
  const done = new Set(
    context.workflow.states.filter((s) => s.category === "done").map((s) => s.id),
  );
  return dispatchOrder(
    tickets.filter((t) => to.has(t.key)),
    tickets,
    (t) => done.has(t.status),
  ).map((ticket) => ({ ticket, to: to.get(ticket.key) as string }));
}

// ── Choosing the node (§7.3) ──────────────────────────────────────────────────

/**
 * Which rule chose a node (§7.3): a `node:` label, the project's or the
 * global `default_node`, or, when the default node lacks a required
 * capability, the first worker that has them all (`capability`).
 */
export type NodeSource = "label" | "project" | "global" | "capability";

export interface NodeChoice {
  /** The node's name as given (`self` names the control node). */
  node: string;
  /** Which rule chose it. */
  source: NodeSource;
}

/** The node named by the ticket's first `node:<name>` label, if any. */
export function nodeLabel(ticket: Pick<Ticket, "labels">): string | undefined {
  const label = (ticket.labels ?? []).find((l) => l.startsWith(NODE_LABEL_PREFIX));
  return label?.slice(NODE_LABEL_PREFIX.length);
}

/**
 * The node a ticket's runs go to (§7.3): its first `node:<name>` label, else
 * the project's `default_node`, else the global `default_node` (`self` by
 * default). Whether that node exists, is a worker and is reachable is the
 * engine's to check.
 */
export function chooseNode(
  ticket: Pick<Ticket, "labels">,
  project: { default_node?: string | undefined },
  global: { default_node?: string | undefined } | undefined,
): NodeChoice {
  const labelled = nodeLabel(ticket);
  if (labelled !== undefined) return { node: labelled, source: "label" };
  if (project.default_node !== undefined) return { node: project.default_node, source: "project" };
  return { node: global?.default_node ?? SELF_NODE, source: "global" };
}

// ── Capabilities (§4.3, §7.3) ─────────────────────────────────────────────────

/** The capabilities a ticket's `needs:<capability>` labels name, in label order. */
export function ticketNeeds(ticket: Pick<Ticket, "labels">): string[] {
  return (ticket.labels ?? [])
    .filter((l) => l.startsWith(NEEDS_LABEL_PREFIX))
    .map((l) => l.slice(NEEDS_LABEL_PREFIX.length));
}

/** Requirements that add up (§7.3): every capability of every list, each once, in order. */
export function combineRequirements(
  ...lists: readonly (readonly string[] | undefined)[]
): string[] {
  return [...new Set(lists.flatMap((l) => l ?? []))];
}

/** The required capabilities a node with `capabilities` lacks, in the order required. */
export function missingCapabilities(
  capabilities: readonly string[] | undefined,
  required: readonly string[],
): string[] {
  const has = new Set(capabilities ?? []);
  return required.filter((c) => !has.has(c));
}

/** Capabilities as a list for a message: `a`, `a and b`, `a, b and c`. */
export function capabilityList(capabilities: readonly string[]): string {
  if (capabilities.length <= 1) return capabilities.join("");
  return `${capabilities.slice(0, -1).join(", ")} and ${capabilities.at(-1)}`;
}

// ── Capacity (§7.4) ───────────────────────────────────────────────────────────

export interface CapacityLimits {
  /** Implementation and planning runs per project (`max_agents`). */
  maxAgents: number;
  /** Review runs per project (`max_reviewers`). */
  maxReviewers: number;
  /** Runs of all projects on the node, chats aside (`[nodes.<name>] max_agents`); none when left out. */
  nodeMaxAgents?: number | undefined;
}

/**
 * Whether a run takes a place of its project's and its node's limits (§7.4):
 * an unfinished one does, except a chat's, which has a limit of its own (§9.3).
 */
export function takesPlace(run: Pick<Run, "kind" | "state">): boolean {
  return run.kind !== "chat" && isRunInProgress(run);
}

/**
 * Whether the limits allow another run of `kind` for `project` on `node`
 * (§7.4); otherwise which limit is reached. Counts the runs that take a place
 * ({@link takesPlace}): those of the project of the same pool (a planning run
 * counts against `max_agents`), and those of every project on the node. A
 * chat run needs none. Run nodes are compared as given,
 * so the caller names each node one way. Without `node`, only the project
 * limits are checked.
 */
export function runCapacity(
  kind: RunKind,
  project: string,
  node: string | undefined,
  runs: Iterable<Pick<Run, "kind" | "project" | "node" | "state">>,
  limits: CapacityLimits,
): true | string {
  if (kind === "chat") return true;
  const reviews = kind === "review";
  let inProject = 0;
  let onNode = 0;
  for (const run of runs) {
    if (!takesPlace(run)) continue;
    if (run.project === project && (run.kind === "review") === reviews) inProject++;
    if (node !== undefined && run.node === node) onNode++;
  }
  const limit = reviews ? limits.maxReviewers : limits.maxAgents;
  if (inProject >= limit) {
    return `the project's limit of ${count(limit, reviews ? "reviewer" : "agent")} is reached`;
  }
  if (node !== undefined && limits.nodeMaxAgents !== undefined && onNode >= limits.nodeMaxAgents) {
    return `node ${node}'s limit of ${count(limits.nodeMaxAgents, "agent")} is reached`;
  }
  return true;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

// ── `.board/ticket.md` (§7.5) ─────────────────────────────────────────────────

export interface TicketBriefInput {
  ticket: Ticket;
  project: { slug: string; name: string };
  branch: string;
  /** The ticket's dependencies: key, title and state; a missing ticket has no title. */
  dependencies: { key: string; title: string | null; status: string | null }[];
  /**
   * For a review run (§8.2): the diff it reviews, as commits. The brief then
   * names the command that shows it.
   */
  diff?: { base: string; head: string } | undefined;
  /** The latest review round, if any. */
  review?: Pick<Review, "round" | "verdict" | "findings" | "criteria" | "verdict_note"> | null;
  /** The person's comment from "Request changes" (§8.4), for the rework run that answers it. */
  comment?: string | undefined;
  /** The hand-off note of a run that took over after a usage limit (§7.11). */
  handoff?: string | undefined;
  /** The pull request's fix request (§8.5), for the rework run that answers it. */
  fix?: Parameters<typeof prFixText>[0];
}

/**
 * The `.board/ticket.md` an agent reads (§7.5): the ticket, its
 * dependencies' titles, the latest review's findings, if any, the
 * person's requested changes (§8.4), quoted, and the pull request's fix
 * request (§8.5). No run starts on a ticket that waits for the person's
 * acceptance (§14.7); a brief of one leaves its text out all the same.
 */
export function ticketBrief(input: TicketBriefInput): string {
  const { ticket, project, branch, dependencies, review, diff } = input;
  const facts = [
    `- Project: ${project.name} (${project.slug})`,
    `- Type: ${ticket.type}`,
    ...(ticket.priority !== undefined ? [`- Priority: ${ticket.priority}`] : []),
    ...(ticket.risk != null ? [`- Risk: ${ticket.risk}`] : []),
    ...(ticket.labels && ticket.labels.length > 0 ? [`- Labels: ${ticket.labels.join(", ")}`] : []),
    ...(ticket.due != null ? [`- Due: ${ticket.due}`] : []),
    ...(ticket.parent != null ? [`- Parent: ${ticket.parent}`] : []),
    `- Branch: ${branch}`,
    ...(diff ? [`- Commit: ${diff.head}`, `- Diff: \`git diff ${diff.base} ${diff.head}\``] : []),
  ];
  const parts = [
    `# ${ticket.key}: ${ticket.title}`,
    facts.join("\n"),
    awaitsAcceptance(ticket)
      ? "The person hasn't accepted this ticket's text yet."
      : withoutOutsideComments(ticket.body).trim(),
  ];
  if (dependencies.length > 0) {
    parts.push(
      [
        "## Dependencies",
        "",
        ...dependencies.map((d) =>
          d.title === null
            ? `- ${d.key} (no such ticket)`
            : `- ${d.key}: ${d.title}${d.status === null ? "" : ` (${d.status})`}`,
        ),
      ].join("\n"),
    );
  }
  if (review) {
    const lines = [`## Latest review (round ${review.round}: ${review.verdict})`];
    if (review.verdict_note) lines.push("", review.verdict_note);
    const unmet = review.criteria.filter((c) => !c.met);
    if (unmet.length > 0) {
      lines.push("", "Criteria not met:", "");
      for (const c of unmet) lines.push(`- ${c.text}${c.evidence ? `: ${c.evidence}` : ""}`);
    }
    if (review.findings.length > 0) {
      lines.push("", "Findings:", "");
      for (const f of review.findings) {
        const where = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
        lines.push(`- [${f.severity}] ${f.title}${where}`);
        if (f.detail)
          lines.push(
            ...f.detail
              .trim()
              .split("\n")
              .map((l) => `  ${l}`),
          );
      }
    }
    parts.push(lines.join("\n"));
  }
  if (input.comment?.trim()) parts.push(humanCommentText(input.comment));
  if (input.handoff?.trim()) parts.push(input.handoff.trim());
  if (input.fix) parts.push(prFixText(input.fix));
  return `${parts.filter((p) => p !== "").join("\n\n")}\n`;
}
