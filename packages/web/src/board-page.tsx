/**
 * The Board page (§3.4, §3.1 Level 2): one project's columns, swimlanes and
 * cards, with glyphs, badges and the filter. On large screens a card is
 * moved by dragging it to another column: the columns the engine doesn't
 * allow are dimmed while dragging, and a move the engine rejects springs
 * back with a toast saying why. Below 640 px the board shows one column at a
 * time, with the columns as tabs and swipes between them, and the swimlanes
 * as collapsible sections. Every card's menu offers **Move to…** with only
 * the allowed targets (`GET /v1/tickets/:key/transitions`).
 */
import type { Board, Card, Column, ProjectPause } from "@herdr-board/core";
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ApiFailure, api, post } from "./api.ts";
import {
  allowedTargets,
  type BoardView,
  badges,
  boardView,
  cardIssueBadge,
  collapsedKey,
  GLYPHS,
  type LaneView,
  NO_PARENT,
  parseFilter,
  parseTargets,
  prBadge,
  progressFill,
  progressText,
  readCollapsed,
  relation,
  STATE_NAMES,
  stateName,
  swipeTarget,
  type TargetCheck,
  targetState,
  toggled,
} from "./board.ts";
import type { Notice } from "./inbox.ts";
import { PlanSheet } from "./plan.tsx";
import { PauseControl } from "./projects.tsx";
import {
  agentPath,
  chatPagePath,
  homePath,
  newTicketPagePath,
  projectSettingsPath,
  schedulesPagePath,
  ticketPath,
  workflowPath,
} from "./routes.ts";

/** How far, in px, a press moves before it is a drag (a click otherwise). */
const DRAG_THRESHOLD = 4;
/** How long a rejected card takes to spring back (ms). */
const SPRING_MS = 220;
/** Phones: narrower than this (§3.4). */
const PHONE_QUERY = "(max-width: 639px)";

export interface BoardPageProps {
  project: string;
  /** Goes up with every change the feed reports. */
  revision: number;
  now: Date;
  toast: (notice: Notice) => void;
  onSessionEnded: () => void;
}

export function BoardPage({ project, revision, now, toast, onSessionEnded }: BoardPageProps) {
  const { board, error, missing, reload } = useBoard(project, revision, onSessionEnded);
  const phone = useMediaQuery(PHONE_QUERY);
  const [filterText, setFilterText] = useState("");
  const [planning, setPlanning] = useState(false);
  const [collapsedLanes, setCollapsedLanes] = useCollapsedLanes(project);
  const [columnToggles, setColumnToggles] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    setColumnToggles(new Set());
    setPlanning(false);
  }, [project]);

  const view = useMemo(
    () =>
      board === null
        ? null
        : boardView(board, { collapsedLanes, columnToggles, filter: parseFilter(filterText) }),
    [board, collapsedLanes, columnToggles, filterText],
  );

  /** Asks the engine to move `card` to `to`; resolves with whether it did. */
  const move = useCallback(
    async (card: Card, to: string): Promise<boolean> => {
      try {
        const answer = await post<{ warnings?: { message: string }[] }>(
          `/v1/tickets/${encodeURIComponent(card.key)}/transition`,
          { to },
        );
        const warnings = answer?.warnings ?? [];
        if (warnings.length > 0) {
          toast({
            id: `move-${card.key}-${Date.now()}`,
            title: `${card.key} moved to ${stateName(board?.columns ?? [], to)}`,
            body: warnings.map((w) => w.message).join("; "),
            level: "warning",
            href: ticketPath(card.key),
          });
        }
      } catch (failure) {
        if (failure instanceof ApiFailure && failure.signedOut) {
          onSessionEnded();
          return false;
        }
        toast({
          id: `move-${card.key}-${Date.now()}`,
          title: `${card.key} can't move to ${stateName(board?.columns ?? [], to)}`,
          body: failure instanceof Error ? failure.message : String(failure),
          level: "warning",
          href: ticketPath(card.key),
        });
        return false;
      }
      await reload();
      return true;
    },
    [board, onSessionEnded, reload, toast],
  );

  return (
    <div class="board-page">
      <Toolbar
        project={project}
        filterText={filterText}
        setFilterText={setFilterText}
        view={view}
        plan={() => setPlanning(true)}
        paused={board?.paused}
        reload={reload}
        onSessionEnded={onSessionEnded}
      />
      {planning && (
        <PlanSheet
          project={project}
          onClose={() => setPlanning(false)}
          onStarted={(text) => {
            setPlanning(false);
            toast({
              id: `plan-${project}-${Date.now()}`,
              title: `Planning for ${project}`,
              body: text,
              level: "info",
              href: homePath(project),
            });
          }}
          onSessionEnded={onSessionEnded}
        />
      )}
      {error && (
        <p role="alert" class="problem">
          {error}
        </p>
      )}
      {missing && (
        <p>
          There's no project <code>{project}</code>. <a href={homePath()}>Go home</a>.
        </p>
      )}
      {!missing && view === null && <p class="muted">Loading…</p>}
      {view !== null && view.columns.length === 0 && (
        <p class="muted">The workflow puts no state on the board.</p>
      )}
      {view !== null &&
        view.columns.length > 0 &&
        (phone ? (
          <PhoneBoard
            project={project}
            view={view}
            now={now}
            move={move}
            toggleLane={(id) => setCollapsedLanes(toggled(collapsedLanes, id))}
          />
        ) : (
          <DesktopBoard
            view={view}
            now={now}
            move={move}
            toggleLane={(id) => setCollapsedLanes(toggled(collapsedLanes, id))}
            toggleColumn={(id) => setColumnToggles(toggled(columnToggles, id))}
          />
        ))}
    </div>
  );
}

// ── Data ──────────────────────────────────────────────────────────────────────

/**
 * The project's board, loaded at the start and again whenever `revision`
 * changes. Loads never overlap: a change during a load starts one more after
 * it. `reload` resolves once the board is read again.
 */
function useBoard(
  project: string,
  revision: number,
  onSessionEnded: () => void,
): { board: Board | null; error: string | null; missing: boolean; reload: () => Promise<void> } {
  const [state, setState] = useState<{
    project: string;
    board: Board | null;
    error: string | null;
    missing: boolean;
  }>({ project, board: null, error: null, missing: false });
  const running = useRef<Promise<void> | null>(null);
  const again = useRef(false);
  const latest = useRef({ project, onSessionEnded });
  latest.current = { project, onSessionEnded };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback((): Promise<void> => {
    if (running.current !== null) {
      again.current = true;
      return running.current;
    }
    const run = (async () => {
      do {
        again.current = false;
        const slug = latest.current.project;
        try {
          const board = await api<Board>(`/v1/projects/${encodeURIComponent(slug)}/board`);
          if (!mounted.current || slug !== latest.current.project) continue;
          setState({ project: slug, board, error: null, missing: false });
        } catch (failure) {
          if (!mounted.current || slug !== latest.current.project) continue;
          if (failure instanceof ApiFailure && failure.signedOut) {
            latest.current.onSessionEnded();
            return;
          }
          if (failure instanceof ApiFailure && failure.status === 404) {
            setState({ project: slug, board: null, error: null, missing: true });
          } else {
            const message = failure instanceof Error ? failure.message : String(failure);
            setState((current) => ({ ...current, project: slug, error: message }));
          }
        }
      } while (again.current && mounted.current);
    })().finally(() => {
      running.current = null;
    });
    running.current = run;
    return run;
  }, []);

  // Reload on every change the feed reports, and when the project changes;
  // the first load waits for the feed's hello (revision 0 before it).
  useEffect(() => {
    if (revision > 0) reload();
  }, [revision, project, reload]);

  const current = state.project === project;
  return {
    board: current ? state.board : null,
    error: current ? state.error : null,
    missing: current && state.missing,
    reload,
  };
}

/** Whether `query` matches, following changes (a phone turned, a window resized). */
function useMediaQuery(query: string): boolean {
  const media = () => (typeof window.matchMedia === "function" ? window.matchMedia(query) : null);
  const [matches, setMatches] = useState(() => media()?.matches ?? false);
  useEffect(() => {
    const list = media();
    if (list === null) return;
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener("change", update);
    return () => list.removeEventListener("change", update);
  }, [query]);
  return matches;
}

/** The project's collapsed lanes, kept by this browser across visits. */
function useCollapsedLanes(project: string): [ReadonlySet<string>, (lanes: Set<string>) => void] {
  const read = () => {
    try {
      return readCollapsed(window.localStorage.getItem(collapsedKey(project)));
    } catch {
      return new Set<string>();
    }
  };
  const [lanes, setLanes] = useState<{ project: string; ids: ReadonlySet<string> }>(() => ({
    project,
    ids: read(),
  }));
  const current = lanes.project === project ? lanes.ids : read();
  const set = useCallback(
    (ids: Set<string>) => {
      setLanes({ project, ids });
      try {
        window.localStorage.setItem(collapsedKey(project), JSON.stringify([...ids]));
      } catch {
        // Kept for this visit only.
      }
    },
    [project],
  );
  return [current, set];
}

// ── Toolbar ───────────────────────────────────────────────────────────────────

/** The board's tools; the breadcrumb above switches projects (§3.4). */
function Toolbar({
  project,
  filterText,
  setFilterText,
  view,
  plan,
  paused,
  reload,
  onSessionEnded,
}: {
  project: string;
  filterText: string;
  setFilterText: (text: string) => void;
  view: BoardView | null;
  /** Opens New from prompt. */
  plan: () => void;
  paused: ProjectPause | undefined;
  reload: () => void;
  onSessionEnded: () => void;
}) {
  return (
    <div class="board-toolbar">
      <h1>{project}</h1>
      <input
        type="search"
        class="board-filter"
        aria-label="Filter"
        placeholder="Filter: words, label:ui, type:bug"
        value={filterText}
        onInput={(event) => setFilterText(event.currentTarget.value)}
      />
      {view !== null && filterText.trim() !== "" && (
        <span class="muted board-shown">
          {view.shown} of {view.total}
        </span>
      )}
      <a class="board-new" href={newTicketPagePath(project)}>
        New ticket
      </a>
      <button type="button" onClick={plan}>
        New from prompt
      </button>
      <a href={chatPagePath(project)}>Chat</a>
      <a href={schedulesPagePath(project)}>Schedules</a>
      <a class="board-workflow" href={workflowPath(project)}>
        Workflow
      </a>
      <a class="board-settings" href={projectSettingsPath(project)}>
        Settings
      </a>
      <PauseControl
        key={project}
        project={project}
        paused={paused}
        reload={reload}
        onSessionEnded={onSessionEnded}
      />
    </div>
  );
}

// ── Desktop: drag ─────────────────────────────────────────────────────────────

interface Point {
  x: number;
  y: number;
}

/**
 * A drag, from the press to the engine's answer:
 * - `pressed`: the button is down on a card, not yet moved far enough;
 * - `dragging`: the ghost follows the pointer;
 * - `moving`: dropped on another column; the engine's answer is awaited;
 * - `returning`: the drop was refused (or nowhere); the ghost springs back.
 */
interface Drag {
  phase: "pressed" | "dragging" | "moving" | "returning";
  card: Card;
  from: string;
  press: Point;
  /** Where the ghost's top left corner is, in the viewport. */
  ghost: Point;
  /** The pointer's offset inside the card. */
  offset: Point;
  width: number;
  targets: Map<string, TargetCheck> | null;
  over: string | null;
}

/** The column under a point: the nearest element with `data-column`. */
function columnAt(point: Point): string | null {
  const element = document.elementFromPoint(point.x, point.y);
  const column = element?.closest<HTMLElement>("[data-column]");
  return column?.dataset.column ?? null;
}

function useDrag(move: (card: Card, to: string) => Promise<boolean>) {
  const [drag, setDragState] = useState<Drag | null>(null);
  const current = useRef<Drag | null>(null);
  /** Set after a drag, so the click that ends it doesn't open the ticket. */
  const swallowClick = useRef(false);
  const setDrag = useCallback((next: Drag | null) => {
    current.current = next;
    setDragState(next);
  }, []);

  const springBack = useCallback(
    (from: Drag) => {
      setDrag({ ...from, phase: "returning", over: null });
      // One frame later the ghost heads for the card, so the move animates.
      window.requestAnimationFrame(() =>
        window.requestAnimationFrame(() => {
          const drag = current.current;
          if (drag === null || drag.phase !== "returning") return;
          const home = document
            .querySelector(`[data-key="${CSS.escape(drag.card.key)}"]`)
            ?.getBoundingClientRect();
          if (home) setDrag({ ...drag, ghost: { x: home.left, y: home.top } });
          window.setTimeout(() => {
            if (current.current?.phase === "returning") setDrag(null);
          }, SPRING_MS);
        }),
      );
    },
    [setDrag],
  );

  const onPointerDown = useCallback(
    (event: PointerEvent, card: Card, from: string) => {
      if (event.button !== 0 || event.pointerType === "touch") return;
      if (current.current !== null) return;
      const target = event.target as Element | null;
      if (target?.closest("button, .card-menu")) return;
      const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
      // No text selection and no native link drag while dragging.
      event.preventDefault();
      setDrag({
        phase: "pressed",
        card,
        from,
        press: { x: event.clientX, y: event.clientY },
        ghost: { x: box.left, y: box.top },
        offset: { x: event.clientX - box.left, y: event.clientY - box.top },
        width: box.width,
        targets: null,
        over: from,
      });
    },
    [setDrag],
  );

  const active = drag !== null && (drag.phase === "pressed" || drag.phase === "dragging");
  useEffect(() => {
    if (!active) return;
    const onMove = (event: PointerEvent) => {
      const drag = current.current;
      if (drag === null) return;
      const point = { x: event.clientX, y: event.clientY };
      if (drag.phase === "pressed") {
        if (Math.hypot(point.x - drag.press.x, point.y - drag.press.y) < DRAG_THRESHOLD) return;
        const key = drag.card.key;
        api<unknown>(`/v1/tickets/${encodeURIComponent(key)}/transitions`)
          .then((answer) => {
            const now = current.current;
            if (now !== null && now.card.key === key && now.targets === null) {
              setDrag({ ...now, targets: parseTargets(answer) });
            }
          })
          .catch(() => {
            // Unknown targets: every column stays undimmed; the engine decides on drop.
          });
      }
      setDrag({
        ...drag,
        phase: "dragging",
        ghost: { x: point.x - drag.offset.x, y: point.y - drag.offset.y },
        over: columnAt(point),
      });
    };
    const onUp = async (event: PointerEvent) => {
      const drag = current.current;
      if (drag === null) return;
      if (drag.phase === "pressed") {
        setDrag(null);
        return;
      }
      swallowClick.current = true;
      window.setTimeout(() => {
        swallowClick.current = false;
      }, 0);
      const over = columnAt({ x: event.clientX, y: event.clientY });
      if (over === null || over === drag.from) {
        springBack(drag);
        return;
      }
      const moving: Drag = { ...drag, phase: "moving", over };
      setDrag(moving);
      const moved = await move(drag.card, over);
      if (current.current !== moving) return;
      if (moved) setDrag(null);
      else springBack(moving);
    };
    const onKey = (event: KeyboardEvent) => {
      const drag = current.current;
      if (event.key === "Escape" && drag !== null) springBack(drag);
    };
    const onCancel = () => {
      const drag = current.current;
      if (drag !== null) springBack(drag);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
    };
  }, [active, move, setDrag, springBack]);

  const onClickCapture = useCallback((event: MouseEvent) => {
    if (!swallowClick.current) return;
    swallowClick.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  return { drag, onPointerDown, onClickCapture };
}

// ── Desktop ───────────────────────────────────────────────────────────────────

interface BoardProps {
  view: BoardView;
  now: Date;
  move: (card: Card, to: string) => Promise<boolean>;
  toggleLane: (id: string) => void;
}

function DesktopBoard({
  view,
  now,
  move,
  toggleLane,
  toggleColumn,
}: BoardProps & { toggleColumn: (id: string) => void }) {
  const { drag, onPointerDown, onClickCapture } = useDrag(move);
  const [hovered, setHovered] = useState<string | null>(null);
  const dragging = drag !== null && (drag.phase === "dragging" || drag.phase === "moving");
  const template = [
    "minmax(10rem, 14rem)",
    ...view.columns.map((c) => (c.collapsed ? "3rem" : "minmax(9rem, 1fr)")),
  ].join(" ");
  const columnAttrs = (column: Column) => {
    if (!dragging || drag === null) return {};
    return {
      "data-target": targetState(drag.targets, drag.from, column.id),
      ...(drag.over === column.id ? { "data-over": "" } : {}),
    };
  };
  const counts = (column: Column) =>
    view.lanes.reduce((sum, lane) => sum + (lane.cells[column.id]?.length ?? 0), 0);

  return (
    <div class={`board-scroll${dragging ? " is-dragging" : ""}`} onClickCapture={onClickCapture}>
      <div class="board-grid" style={{ gridTemplateColumns: template }} data-testid="board">
        <div class="board-corner" />
        {view.columns.map((column) => (
          <div
            key={column.id}
            class={`column-head${column.collapsed ? " collapsed" : ""}`}
            data-column={column.id}
            data-testid={`column-${column.id}`}
            {...columnAttrs(column)}
          >
            <button
              type="button"
              class="column-toggle"
              aria-expanded={!column.collapsed}
              title={column.collapsed ? `Show ${column.name}` : `Collapse ${column.name}`}
              onClick={() => toggleColumn(column.id)}
            >
              <span class="column-name">{column.name}</span>
              <span class="column-count">{counts(column)}</span>
            </button>
          </div>
        ))}
        {view.lanes.length === 0 && (
          <p class="muted board-empty" style={{ gridColumn: "1 / -1" }}>
            {view.total === 0 ? "No tickets yet." : "No card matches the filter."}
          </p>
        )}
        {view.lanes.map((lane) => (
          <DesktopLane
            key={lane.id}
            lane={lane}
            view={view}
            now={now}
            drag={drag}
            hovered={hovered}
            setHovered={setHovered}
            columnAttrs={columnAttrs}
            onPointerDown={onPointerDown}
            toggleLane={toggleLane}
            move={move}
          />
        ))}
      </div>
      {drag !== null && drag.phase !== "pressed" && (
        <div
          class={`card ghost state-${drag.card.state}${drag.phase === "returning" ? " returning" : ""}`}
          style={{ left: `${drag.ghost.x}px`, top: `${drag.ghost.y}px`, width: `${drag.width}px` }}
          aria-hidden="true"
        >
          <CardFace card={drag.card} now={now} />
        </div>
      )}
    </div>
  );
}

function DesktopLane({
  lane,
  view,
  now,
  drag,
  hovered,
  setHovered,
  columnAttrs,
  onPointerDown,
  toggleLane,
  move,
}: {
  lane: LaneView;
  view: BoardView;
  now: Date;
  drag: Drag | null;
  hovered: string | null;
  setHovered: (key: string | null) => void;
  columnAttrs: (column: Column) => Record<string, string>;
  onPointerDown: (event: PointerEvent, card: Card, from: string) => void;
  toggleLane: (id: string) => void;
  move: (card: Card, to: string) => Promise<boolean>;
}) {
  return (
    <>
      <div class="lane-head" data-testid={`lane-${lane.id}`}>
        <LaneHeader lane={lane} toggle={() => toggleLane(lane.id)} />
      </div>
      {view.columns.map((column) => {
        const cards = lane.cells[column.id] ?? [];
        return (
          <div
            key={column.id}
            class={`cell${column.collapsed ? " collapsed" : ""}`}
            data-column={column.id}
            {...columnAttrs(column)}
          >
            {lane.collapsed || column.collapsed ? (
              cards.length > 0 && (
                <span class="cell-count" title={`${cards.length} in ${column.name}`}>
                  {cards.length}
                </span>
              )
            ) : (
              <ul class="cards">
                {cards.map((card) => (
                  <li key={card.key}>
                    <CardItem
                      card={card}
                      columns={view.columns}
                      now={now}
                      move={move}
                      highlight={relation(view, hovered, card.key)}
                      dragged={
                        drag !== null && drag.phase !== "pressed" && drag.card.key === card.key
                      }
                      onPointerDown={(event) => onPointerDown(event, card, column.id)}
                      onHover={(on) => setHovered(on ? card.key : null)}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </>
  );
}

function LaneHeader({ lane, toggle }: { lane: LaneView; toggle: () => void }) {
  const name = lane.lane.parent ?? "No parent";
  return (
    <div class="lane-header">
      <button
        type="button"
        class="lane-toggle"
        aria-expanded={!lane.collapsed}
        aria-label={`${lane.collapsed ? "Expand" : "Collapse"} ${name}`}
        onClick={toggle}
      >
        {lane.collapsed ? "▸" : "▾"}
      </button>
      <span class="lane-name">
        {lane.lane.parent === null ? (
          <span class="lane-key">No parent</span>
        ) : (
          <a class="lane-key" href={ticketPath(lane.lane.parent)}>
            {lane.lane.parent}
          </a>
        )}
        {lane.lane.title && <span class="lane-title"> {lane.lane.title}</span>}
      </span>
      {lane.id !== NO_PARENT && (
        <span class="lane-progress" title="Done leaf tickets">
          <span class="bar-track">
            <span
              class="bar-fill"
              style={{ width: `${Math.round(progressFill(lane.lane.progress) * 100)}%` }}
            />
          </span>
          <span class="lane-progress-text">{progressText(lane.lane.progress)}</span>
        </span>
      )}
    </div>
  );
}

// ── Cards ─────────────────────────────────────────────────────────────────────

function CardFace({ card, now }: { card: Card; now: Date }) {
  const list = badges(card, now);
  return (
    <>
      <span class="card-line">
        <span class="glyph" title={STATE_NAMES[card.state]} aria-hidden="true">
          {GLYPHS[card.state]}
        </span>
        <span class="visually-hidden">{STATE_NAMES[card.state]}: </span>
        <span class="card-key">{card.key}</span>
      </span>
      <span class="card-title" title={card.title}>
        {card.title}
      </span>
      {list.length > 0 && (
        <span class="badges">
          {list.map((badge) => (
            <span key={badge.text} class={`badge tone-${badge.tone}`} title={badge.tip}>
              {badge.text}
            </span>
          ))}
        </span>
      )}
    </>
  );
}

/**
 * The card's pull request and issue badges (§3.1 Level 2): links that open
 * them in a new tab, outside the card's own link, and that start no drag.
 */
function CardLinks({ card }: { card: Card }) {
  const links = [
    { id: "pr", badge: prBadge(card) },
    { id: "issue", badge: cardIssueBadge(card) },
  ];
  if (links.every(({ badge }) => badge === null)) return null;
  return (
    <span class="card-links">
      {links.map(
        ({ id, badge }) =>
          badge !== null && (
            <a
              key={id}
              class={`badge card-badge-link tone-${badge.tone}`}
              href={badge.url}
              target="_blank"
              rel="noopener noreferrer"
              title={badge.tip}
              aria-label={id === "issue" ? `Issue ${badge.text}` : undefined}
              draggable={false}
              data-testid={`${id}-${card.key}`}
              onPointerDown={(event) => event.stopPropagation()}
            >
              {badge.text}
            </a>
          ),
      )}
    </span>
  );
}

function CardItem({
  card,
  columns,
  now,
  move,
  highlight,
  dragged,
  onPointerDown,
  onHover,
}: {
  card: Card;
  columns: Column[];
  now: Date;
  move: (card: Card, to: string) => Promise<boolean>;
  highlight?: "dependency" | "dependent" | null;
  dragged?: boolean;
  onPointerDown?: (event: PointerEvent) => void;
  onHover?: (on: boolean) => void;
}) {
  const [menu, setMenu] = useState(false);
  const classes = [
    "card",
    `state-${card.state}`,
    card.dimmed ? "dimmed" : "",
    dragged ? "dragged" : "",
    highlight ? `highlight-${highlight}` : "",
    menu ? "menu-open" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: dragging and hovering are for pointers; the link and the menu carry the keyboard's way.
    <div
      class={classes}
      data-key={card.key}
      data-testid={`card-${card.key}`}
      onPointerDown={onPointerDown}
      onMouseEnter={onHover && (() => onHover(true))}
      onMouseLeave={onHover && (() => onHover(false))}
    >
      <a class="card-link" href={ticketPath(card.key)} draggable={false}>
        <CardFace card={card} now={now} />
      </a>
      <CardLinks card={card} />
      <button
        type="button"
        class="card-menu-button"
        aria-label={`Actions for ${card.key}`}
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => setMenu(!menu)}
      >
        ⋯
      </button>
      {menu && <CardMenu card={card} columns={columns} move={move} close={() => setMenu(false)} />}
    </div>
  );
}

/**
 * A card's menu: open the ticket, go to its agent, and **Move to…** with
 * only the targets the engine allows now (§3.4).
 */
function CardMenu({
  card,
  columns,
  move,
  close,
}: {
  card: Card;
  columns: Column[];
  move: (card: Card, to: string) => Promise<boolean>;
  close: () => void;
}) {
  const [targets, setTargets] = useState<Map<string, TargetCheck> | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    api<unknown>(`/v1/tickets/${encodeURIComponent(card.key)}/transitions`)
      .then((answer) => live && setTargets(parseTargets(answer)))
      .catch(
        (failure) =>
          live && setProblem(failure instanceof Error ? failure.message : String(failure)),
      );
    return () => {
      live = false;
    };
  }, [card.key]);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const parent = root.current?.parentElement;
      if (parent && !parent.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", onKey);
    root.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", onKey);
    };
  }, [close]);
  const allowed = targets === null ? null : allowedTargets(targets, columns);
  return (
    <div class="card-menu" role="menu" aria-label={`${card.key} actions`} ref={root}>
      <a role="menuitem" href={ticketPath(card.key)} onClick={close}>
        Open
      </a>
      {card.run !== null && (
        <a role="menuitem" href={agentPath(card.run)} onClick={close}>
          Go to agent
        </a>
      )}
      <MenuGroup label="Move to…">
        {problem !== null && <span class="problem">{problem}</span>}
        {problem === null && allowed === null && <span class="muted">Loading…</span>}
        {allowed !== null && allowed.length === 0 && (
          <span class="muted">No move is allowed now.</span>
        )}
        {allowed?.map((target) => (
          <button
            key={target.id}
            type="button"
            role="menuitem"
            onClick={() => {
              close();
              move(card, target.id);
            }}
          >
            {target.name}
          </button>
        ))}
      </MenuGroup>
    </div>
  );
}

function MenuGroup({ label, children }: { label: string; children: ComponentChildren }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a group inside a menu, not a fieldset.
    <div role="group" aria-label={label} class="menu-group">
      <span class="menu-label" aria-hidden="true">
        {label}
      </span>
      {children}
    </div>
  );
}

// ── Phones ────────────────────────────────────────────────────────────────────

/** The column a phone shows first: the first one that isn't collapsed. */
function firstColumn(columns: readonly Column[]): string | null {
  return (columns.find((c) => !c.collapsed) ?? columns[0])?.id ?? null;
}

function PhoneBoard({ project, view, now, move, toggleLane }: BoardProps & { project: string }) {
  const [chosen, setChosen] = useState<{ project: string; column: string } | null>(null);
  const ids = view.columns.map((c) => c.id);
  const selected =
    chosen !== null && chosen.project === project && ids.includes(chosen.column)
      ? chosen.column
      : firstColumn(view.columns);
  const index = selected === null ? 0 : ids.indexOf(selected);
  const column = view.columns[index];
  const select = (id: string) => setChosen({ project, column: id });
  const tabs = useRef<HTMLDivElement>(null);
  useEffect(() => {
    tabs.current
      ?.querySelector<HTMLElement>("[aria-selected=true]")
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected]);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  if (column === undefined) return null;
  const lanes = view.lanes.filter((lane) => (lane.cells[column.id]?.length ?? 0) > 0);
  const counts = (id: string) =>
    view.lanes.reduce((sum, lane) => sum + (lane.cells[id]?.length ?? 0), 0);

  return (
    <div class="phone-board" data-testid="board">
      <div class="column-tabs" role="tablist" aria-label="Columns" ref={tabs}>
        {view.columns.map((c) => (
          <button
            key={c.id}
            type="button"
            role="tab"
            id={`tab-${c.id}`}
            aria-selected={c.id === column.id}
            aria-controls="column-panel"
            data-testid={`tab-${c.id}`}
            onClick={() => select(c.id)}
          >
            {c.name} <span class="column-count">{counts(c.id)}</span>
          </button>
        ))}
      </div>
      <div
        class="column-panel"
        id="column-panel"
        role="tabpanel"
        aria-labelledby={`tab-${column.id}`}
        data-testid="column-panel"
        data-column={column.id}
        onPointerDown={(event) => {
          start.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
        }}
        onPointerUp={(event) => {
          const from = start.current;
          start.current = null;
          if (from === null || from.id !== event.pointerId) return;
          const next = swipeTarget(
            from,
            { x: event.clientX, y: event.clientY },
            index,
            view.columns.length,
          );
          const id = ids[next];
          if (next !== index && id !== undefined) select(id);
        }}
        onPointerCancel={() => {
          start.current = null;
        }}
      >
        {lanes.length === 0 && (
          <p class="muted">
            {view.total === 0
              ? "No tickets yet."
              : view.shown === 0
                ? "No card matches the filter."
                : `Nothing in ${column.name}.`}
          </p>
        )}
        {lanes.map((lane) => (
          <section key={lane.id} class="lane-section" data-testid={`lane-${lane.id}`}>
            <LaneHeader lane={lane} toggle={() => toggleLane(lane.id)} />
            {!lane.collapsed && (
              <ul class="cards">
                {(lane.cells[column.id] ?? []).map((card) => (
                  <li key={card.key}>
                    <CardItem card={card} columns={view.columns} now={now} move={move} />
                  </li>
                ))}
              </ul>
            )}
            {lane.collapsed && (
              <p class="muted lane-collapsed-count">{lane.cells[column.id]?.length ?? 0} cards</p>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
