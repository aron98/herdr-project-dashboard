// Copied by mods/build.ts from mods/shared/board-sync.js; do not edit.
/**
 * How the inbox and the ticket dialog draw a ticket's waiting conflicts and
 * its Accept (spec §3.1, §14.5, §14.7). What they say and send is in
 * `lib/view-actions.js`, shared with the web board.
 */
import { h_flex, v_flex } from "gpui-base";
import { div } from "gpui-kit";
import { formButton } from "./board-form.js";

const SMALL = 12;
const DIFF_COLOURS = { same: "foreground", board: "blocked", github: "done", gap: "dim" };

/**
 * Each waiting field with both values, and whose to keep.
 *
 * @param {any} t
 * @param {readonly import("@herdr-board/core/view-actions").ConflictView[]} conflicts
 * @param {{
 *   labels: Readonly<Record<"board" | "github", string>>;
 *   legend: string;
 *   busy: boolean;
 *   resolve: (field: string, take: "board" | "github", cx: any) => void;
 * }} options
 */
export function conflictRows(t, conflicts, { labels, legend, busy, resolve }) {
  return conflicts.map((view) =>
    v_flex()
      .id(`conflict-${view.field}`)
      .gap(2)
      .text_size(SMALL)
      .child(
        h_flex()
          .gap(8)
          .flex_wrap()
          .items_center()
          .child(div().flex_none().font_semibold().child(view.label))
          .when(view.diff === null, (el) =>
            el
              .child(div().min_w(0).child(`Board: ${view.board}`))
              .child(div().min_w(0).child(`GitHub: ${view.github}`)),
          )
          .children(
            /** @type {const} */ (["board", "github"]).map((take) =>
              formButton(
                t,
                `take-${take}-${view.field}`,
                labels[take],
                (cx) => resolve(view.field, take, cx),
                { disabled: busy },
              ),
            ),
          ),
      )
      .when(view.diff !== null, (el) =>
        el.child(div().text_color(t.dim).child(legend)).child(
          v_flex()
            .id(`conflict-diff-${view.field}`)
            .max_h(240)
            .overflow_y_scrollbar()
            .p(6)
            .rounded(4)
            .bg(t.background)
            .font_family("monospace")
            .children(
              (view.diff ?? []).map((line) =>
                div().text_color(t[DIFF_COLOURS[line.kind]]).child(`${line.mark} ${line.text}`),
              ),
            ),
        ),
      ),
  );
}

/**
 * Accept, with what it means (§14.7).
 *
 * @param {any} t
 * @param {{ label: string; note: string; busy: boolean; accept: (cx: any) => void }} options
 */
export function acceptRow(t, { label, note, busy, accept }) {
  return h_flex()
    .gap(8)
    .items_center()
    .text_size(SMALL)
    .child(div().flex_1().min_w(0).text_color(t.muted).child(note))
    .child(formButton(t, "accept", label, accept, { primary: true, disabled: busy }));
}
