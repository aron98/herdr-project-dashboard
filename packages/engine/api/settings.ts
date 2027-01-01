/**
 * The settings endpoints (§12.5, §13.3), for the human token (or a web
 * session) only: `GET` and `PATCH /v1/settings` (`config.toml`) and `GET
 * /v1/settings/schema` (`POST /v1/nodes/check` is in `nodes.ts`). A project's settings are
 * read and written at `/v1/projects/:slug` (`read.ts`, `write.ts`).
 */
import {
  effectiveProject,
  type Project,
  type ProjectConfig,
  type RestartPending,
  SETTINGS,
  type SettingChange,
  type SettingSource,
  tomlLines,
} from "@herdr-board/core";
import { type Integration, integrationOf } from "../forge/integration.ts";
import { readSettingsRequest, settingsVersion } from "../settings/patch.ts";
import type { WriteProblem } from "../store/store.ts";
import { ApiError, badRequest, json, readJson } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

export function settingsRoutes(router: Router, context: ApiContext): void {
  const settings = () => {
    if (!context.settings) {
      throw new ApiError(503, "unavailable", "this engine has no config.toml to read or write");
    }
    return context.settings;
  };

  router.get("/v1/settings", async () => json(await settings().read()));

  router.patch("/v1/settings", async ({ request }) => {
    const body = await readJson(request);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw badRequest("invalid_request", "the request body must be a JSON object");
    }
    const write = readSettingsRequest(body as Record<string, unknown>, false);
    return json(await settings().write(write));
  });

  router.get("/v1/settings/schema", () => json({ settings: SETTINGS }));
}

/** What `GET /v1/projects/:slug` answers to the human token (§13.3). */
export interface ProjectSettingsView {
  project: Omit<Project, "workflow">;
  /** The path of `project.toml`. */
  file: string;
  version: string | null;
  /** The settings `project.toml` sets. */
  settings: ProjectConfig;
  effective: Record<string, unknown>;
  sources: Record<string, SettingSource>;
  /** The line each setting and table is written on in `project.toml`, by its dotted path (§12.5). */
  lines: Record<string, number>;
  /** The global settings written but not yet in use (§12.5). */
  restart_pending: RestartPending[];
  /** The configured `[integrate] mode`, the one in effect, and why they differ (§8.5). */
  integration: Integration;
  /** What weakens the sandbox of the project's runs: "runs unsandboxed: …", "shares <node> with …" (§7.12). */
  marks: string[];
}

/** What `PATCH /v1/projects/:slug` answers. */
export interface ProjectSettingsWriteView extends ProjectSettingsView {
  changes: SettingChange[];
  checking: string[];
  diff?: string;
  /** Nodes the patch names that `config.toml` doesn't declare; the write still stands. */
  warnings: WriteProblem[];
}

/** A project's settings as `project.toml` holds them, with its text. */
export function projectSettingsView(
  context: ApiContext,
  slug: string,
  config: ProjectConfig,
  text: string | undefined,
): ProjectSettingsView {
  const flow = context.store.project(slug)?.workflow;
  const { effective, sources } = effectiveProject(context.store.global ?? {}, config);
  return {
    project: { ...config, slug },
    file: context.store.folder.projectFile(slug),
    version: settingsVersion(text),
    settings: config,
    effective,
    sources,
    lines: tomlLines(text ?? ""),
    restart_pending: context.settings?.restartPending() ?? [],
    integration: integrationOf(config, context.store.global),
    marks: flow ? context.store.permissionMarks({ ...config, slug, workflow: flow }) : [],
  };
}
