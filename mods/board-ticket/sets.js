/**
 * A permission set a ticket asks for (spec §7.12), as the Details tab and
 * the draft view draw it: its name, state and buttons, then what it adds,
 * who asked and why.
 */

import { h_flex, v_flex } from "gpui-base";
import { div } from "gpui-kit";
import { askedBy, REQUEST_STATES, setAdds } from "./ticket.js";

const SMALL = 12;

/**
 * @param {any} t The theme.
 * @param {string} id
 * @param {import("./ticket.js").RequestedSet} set
 * @param {{ state?: string; button: any }} options `state` replaces the set's own.
 */
export function requestedSet(t, id, set, { state, button }) {
  const line = (/** @type {string} */ text, /** @type {any} */ colour) =>
    div().w_full().min_w(0).text_size(SMALL).text_color(colour).child(text);
  const settled = state !== undefined || set.state === "pre_approved";
  return v_flex()
    .id(id)
    .gap(1)
    .pb(4)
    .child(
      h_flex()
        .gap(8)
        .items_center()
        .child(div().flex_none().font_semibold().child(set.set))
        .child(
          div()
            .flex_1()
            .min_w(0)
            .text_size(SMALL)
            .text_color(settled ? t.muted : t.blocked)
            .child(state ?? REQUEST_STATES[set.state]),
        )
        .child(button),
    )
    .when(set.description !== "", (el) => el.child(line(set.description, t.foreground)))
    .children(setAdds(set).map((adds) => line(adds, t.muted)))
    .child(line(askedBy(set), t.dim));
}
