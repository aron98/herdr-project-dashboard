/**
 * Workflow (§3.4): the project's workflow graph, read-only, drawn as the
 * workflow editor draws it (§3.1): boxes coloured by category with the
 * board's column order, arrows labelled with their actors and guard count.
 * Below it, the same workflow as lists, which read better on a phone. The
 * workflow is edited only in the Herdr app.
 */
import type { Health } from "@herdr-board/core";
import { workflowFileProblems } from "@herdr-board/core/workflow-graph";
import { Fragment } from "preact";
import { useResource } from "./resource.ts";
import { homePath } from "./routes.ts";
import {
  ACTOR_NAMES,
  type ArrowView,
  CATEGORY_NAMES,
  type WorkflowAnswer,
  type WorkflowView,
  workflowView,
} from "./workflow.ts";

/** The longest name a box shows in full; longer ones end in `…`. */
const BOX_NAME_LENGTH = 20;

export interface WorkflowPageProps {
  project: string;
  /** Goes up with every change the feed reports. */
  revision: number;
  onSessionEnded: () => void;
}

export function WorkflowPage({ project, revision, onSessionEnded }: WorkflowPageProps) {
  const path = `/v1/projects/${encodeURIComponent(project)}/workflow`;
  const { data, error, reload } = useResource<WorkflowAnswer>(path, revision, onSessionEnded);
  const health = useResource<Health>("/v1/health", revision, onSessionEnded);
  const problems = workflowFileProblems(project, health.data?.problems.invalid_files ?? []);
  if (error?.status === 404 && problems.length === 0) {
    return (
      <div class="workflow">
        <h1>Workflow</h1>
        <p role="alert" class="problem">
          There is no project “{project}”.
        </p>
        <p>
          <a href={homePath()}>Go home</a>
        </p>
      </div>
    );
  }
  const view = data === null ? null : workflowView(data);
  return (
    <div class="workflow">
      <h1>Workflow</h1>
      {error && (
        <p role="alert" class="problem">
          {error.message}{" "}
          <button type="button" onClick={reload}>
            Try again
          </button>
        </p>
      )}
      {problems.length > 0 && (
        <div role="alert" data-testid="workflow-problems">
          <p class="problem">
            The engine can't use the workflow as it is written
            {view === null ? ":" : "; the one below is the last that was valid:"}
          </p>
          <ul class="problems">
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </div>
      )}
      {view === null && !error && <p class="muted">Loading…</p>}
      {view !== null && (
        <>
          <p class="muted" data-testid="workflow-source">
            {view.source} It can be edited only in the Herdr app, from the board's toolbar.
          </p>
          <Graph project={project} view={view} />
          <Legend />
          <States view={view} />
          <Transitions view={view} />
        </>
      )}
    </div>
  );
}

function Graph({ project, view }: { project: string; view: WorkflowView }) {
  const { x, y, width, height } = view.viewBox;
  return (
    <div class="workflow-canvas" data-testid="workflow-graph">
      <svg
        role="img"
        aria-label={`The workflow of ${project}: ${view.states.length} states, ${view.transitions.length} transitions`}
        viewBox={`${x} ${y} ${width} ${height}`}
        width={width}
        height={height}
      >
        <g class="arrows">
          {view.arrows.map((arrow) => (
            <Arrow key={arrow.index} arrow={arrow} />
          ))}
        </g>
        <g class="boxes">
          {view.boxes.map((box) => (
            <g
              key={box.id}
              class={`box cat-${box.category}${box.hidden_on_board ? " hidden-on-board" : ""}`}
              data-testid={`state-${box.id}`}
            >
              <title>
                {box.name} ({CATEGORY_NAMES[box.category]}, column {box.order})
              </title>
              <rect x={box.x} y={box.y} width={box.width} height={box.height} rx={8} />
              <text class="box-name" x={box.x + 12} y={box.y + 30}>
                {shorten(box.name)}
              </text>
              <text class="box-category" x={box.x + 12} y={box.y + box.height - 14}>
                {CATEGORY_NAMES[box.category]}
                {box.hidden_on_board ? " · hidden" : ""}
                {box.collapsed ? " · collapsed" : ""}
              </text>
              <circle class="box-order" cx={box.x + box.width - 18} cy={box.y + 18} r={11} />
              <text class="box-order-number" x={box.x + box.width - 18} y={box.y + 22}>
                {box.order}
              </text>
            </g>
          ))}
        </g>
      </svg>
    </div>
  );
}

function Arrow({ arrow }: { arrow: ArrowView }) {
  const { start, end, label } = arrow.shape;
  return (
    <g class={`arrow${arrow.from === "*" ? " any" : ""}`} data-testid={`transition-${arrow.index}`}>
      <title>
        {arrow.title}: {arrow.actors.split("").map(actorName).join(", ")}
        {arrow.guards > 0 ? `, ${arrow.guards} guard${arrow.guards === 1 ? "" : "s"}` : ""}
      </title>
      <line x1={start.x} y1={start.y} x2={end.x} y2={end.y} />
      <polygon points={arrow.head} />
      <text class="arrow-label" x={label.x} y={label.y + 4}>
        {arrow.label}
      </text>
    </g>
  );
}

function Legend() {
  return (
    <ul class="workflow-legend" aria-label="Legend">
      {Object.entries(CATEGORY_NAMES).map(([category, name]) => (
        <li key={category}>
          <span class={`swatch cat-${category}`} aria-hidden="true" />
          {name}
        </li>
      ))}
      <li>
        <strong>H</strong> human, <strong>A</strong> agent, <strong>S</strong> system;{" "}
        <strong>· n</strong> guards
      </li>
    </ul>
  );
}

function States({ view }: { view: WorkflowView }) {
  return (
    <section aria-labelledby="states-heading">
      <h2 id="states-heading">States</h2>
      <p class="muted">In the board's column order.</p>
      <ol class="workflow-states" data-testid="workflow-states">
        {view.states.map((state) => (
          <li key={state.id} class={`cat-${state.category}`}>
            <span class="swatch" aria-hidden="true" />
            <span class="state-name">{state.name}</span> <code>{state.id}</code>{" "}
            <span class="muted">{CATEGORY_NAMES[state.category]}</span>
            {state.flags.length > 0 && <span class="muted"> · {state.flags.join(", ")}</span>}
            {state.effects.length > 0 && (
              <span class="effects"> · on enter: {state.effects.join(", ")}</span>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

function Transitions({ view }: { view: WorkflowView }) {
  return (
    <section aria-labelledby="transitions-heading">
      <h2 id="transitions-heading">Transitions</h2>
      <ul class="workflow-transitions" data-testid="workflow-transitions">
        {view.transitions.map((t) => (
          <li key={t.index}>
            <span class="transition-name">
              {t.from} → {t.to}
            </span>{" "}
            <span class="muted">by {t.actors}</span>
            {t.guards.length > 0 && (
              <span class="guards">
                {" "}
                · if{" "}
                {t.guards.map((guard, i) => (
                  <Fragment key={guard}>
                    {i > 0 && ", "}
                    <code>{guard}</code>
                  </Fragment>
                ))}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function actorName(letter: string): string {
  return ACTOR_NAMES[letter as keyof typeof ACTOR_NAMES] ?? letter;
}

function shorten(name: string): string {
  return name.length > BOX_NAME_LENGTH ? `${name.slice(0, BOX_NAME_LENGTH - 1)}…` : name;
}
