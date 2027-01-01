/** The project a new ticket or a plan is for, when the props name none (the palette). */

import { div } from "gpui-kit";
import { formChips } from "./lib/board-form.js";

/**
 * @param {any} t
 * @param {import("./lib/board-client.js").Resource<any>} projects `GET /v1/projects`.
 * @param {string | null} current
 * @param {(slug: string, cx: any) => void} pick
 */
export function projectChips(t, projects, current, pick) {
  const list = projects.data?.projects;
  if (list === undefined || list.length === 0) {
    const text =
      list === undefined
        ? (projects.error?.message ?? "Loading…")
        : 'No projects yet: "Board: new project" in the palette';
    return div().pt(4).text_color(t.dim).child(text);
  }
  const choices = list.map((p) => ({ value: p.slug, label: p.name ?? p.slug }));
  return formChips(t, "project", choices, (slug) => slug === current, pick);
}
