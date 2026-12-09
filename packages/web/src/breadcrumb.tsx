/**
 * The breadcrumb strip under the bar (§3.4), drawn from `crumbs.ts`. The
 * project part opens a quick switcher; on phones the parts before the last
 * two go under an overflow menu, so the strip never scrolls sideways. Pages
 * tell the shell what their address doesn't say (`useCrumbFacts`).
 */
import { createContext } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { type Crumb, type CrumbFacts, matchProjects, splitForPhone } from "./crumbs.ts";

/** Where pages report their facts; the shell provides it. */
export const CrumbFactsContext = createContext<(facts: CrumbFacts) => void>(() => {});

/** Reports the page's facts while it is shown. */
export function useCrumbFacts(project: string | null | undefined, ticket?: string | null): void {
  const report = useContext(CrumbFactsContext);
  useEffect(() => {
    report({ project: project ?? null, ticket: ticket ?? null });
  }, [report, project, ticket]);
  useEffect(() => () => report({}), [report]);
}

export interface BreadcrumbProps {
  crumbs: readonly Crumb[];
  /** Every project, for the switcher; `null` while loading. */
  projects: readonly string[] | null;
  /** The address the switcher opens for a project. */
  switchTo: (project: string) => string;
}

export function Breadcrumb({ crumbs, projects, switchTo }: BreadcrumbProps) {
  const [open, setOpen] = useState<"more" | "switch" | null>(null);
  const strip = useRef<HTMLElement>(null);
  // Closes on a click elsewhere, on Esc, and when the page changes.
  useEffect(() => {
    if (open === null) return;
    const outside = (event: Event) => {
      if (!strip.current?.contains(event.target as Node)) setOpen(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(null);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const page = crumbs.map((c) => c.href ?? c.label).join("\n");
  useEffect(() => setOpen(null), [page]);

  const { hidden } = splitForPhone(crumbs);
  const close = () => setOpen(null);
  return (
    <nav
      class="crumbs"
      aria-label="Breadcrumb"
      ref={strip}
      data-testid="breadcrumb"
      onKeyDown={(event) => {
        // Esc closes an open menu, and the focus goes back to the strip.
        if (event.key === "Escape" && open !== null) {
          event.preventDefault();
          setOpen(null);
        }
      }}
    >
      <ol>
        {hidden.length > 0 && (
          <li class="crumb crumb-more">
            <button
              type="button"
              class="crumb-button"
              aria-label="More of the path"
              aria-expanded={open === "more"}
              aria-haspopup="true"
              onClick={() => setOpen(open === "more" ? null : "more")}
            >
              …
            </button>
            {open === "more" && (
              <ul class="crumb-menu" data-testid="crumb-overflow">
                {hidden.map(
                  (crumb) =>
                    crumb.href !== null && (
                      <li key={crumb.label}>
                        <a href={crumb.href} onClick={close}>
                          {crumb.label}
                        </a>
                      </li>
                    ),
                )}
              </ul>
            )}
          </li>
        )}
        {crumbs.map((crumb, i) => (
          <li
            key={`${i}:${crumb.label}`}
            class={["crumb", i === 0 && "crumb-first", i < hidden.length && "crumb-early"]
              .filter(Boolean)
              .join(" ")}
            data-testid="crumb"
          >
            {crumb.href === null ? (
              <span class="crumb-label" aria-current="page" title={crumb.label}>
                {crumb.label}
              </span>
            ) : (
              <a class="crumb-label" href={crumb.href} title={crumb.label}>
                {crumb.label}
              </a>
            )}
            {crumb.project !== undefined && projects !== null && projects.length > 1 && (
              <ProjectSwitcher
                current={crumb.project}
                projects={projects}
                switchTo={switchTo}
                open={open === "switch"}
                toggle={() => setOpen(open === "switch" ? null : "switch")}
                close={close}
              />
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** The project part's quick switcher: a filter and a link per project. */
function ProjectSwitcher({
  current,
  projects,
  switchTo,
  open,
  toggle,
  close,
}: {
  current: string;
  projects: readonly string[];
  switchTo: (project: string) => string;
  open: boolean;
  toggle: () => void;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const filter = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!open) return;
    setQuery("");
    filter.current?.focus();
  }, [open]);
  const shown = matchProjects(projects, query);
  return (
    <>
      <button
        type="button"
        class="crumb-button crumb-switch"
        aria-label="Switch project"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={toggle}
      >
        ▾
      </button>
      {open && (
        <div class="crumb-menu crumb-switcher" data-testid="project-switcher">
          <input
            ref={filter}
            type="search"
            aria-label="Find a project"
            placeholder="Find a project"
            value={query}
            onInput={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              // Enter opens the first match.
              if (event.key !== "Enter") return;
              event.preventDefault();
              list.current?.querySelector<HTMLAnchorElement>("a")?.click();
            }}
          />
          <ul ref={list} aria-label="Projects">
            {shown.map((slug) => (
              <li key={slug}>
                <a
                  href={switchTo(slug)}
                  aria-current={slug === current ? "true" : undefined}
                  onClick={close}
                >
                  {slug}
                </a>
              </li>
            ))}
            {shown.length === 0 && <li class="muted">No project matches.</li>}
          </ul>
        </div>
      )}
    </>
  );
}
