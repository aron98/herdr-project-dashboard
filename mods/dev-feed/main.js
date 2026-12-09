/**
 * dev-feed: the smallest mod on the shared client (M3.1). It shows whether
 * the engine is reachable, its health, and the change feed's latest changes,
 * live. A developer's check of the mod foundation, not one of the product's
 * mods: `board mods install` installs only `board-*` folders.
 *
 * Try it: symlink this folder as `~/.config/herdr-app/mods/board-dev-feed` and
 * run `herdr-app do mod.open --name board-dev-feed`. Props may name another
 * `client.toml`: `{ "client_toml": "/path/to/client.toml" }`.
 */

import { h_flex, v_flex } from "gpui-base";
import { div, View } from "gpui-kit";
import { props, theme } from "herdr";
import { createBoardClient, startBoardClient } from "./lib/board-io.js";

/** @typedef {import("./lib/contract.js").Health} Health */

const STATUS_TEXT = {
  starting: "Connecting…",
  live: "Live",
  disconnected: "Reconnecting…",
  offline: "Engine unreachable",
  unauthorized: "Token refused",
  unconfigured: "Not set up",
  stopped: "Stopped",
};

export default class DevFeed extends View {
  init(_props, cx) {
    const configPath = props()?.client_toml;
    this.client = createBoardClient(typeof configPath === "string" ? { configPath } : {});
    /** @type {import("./lib/board-client.js").Resource<Health>} */
    this.health = this.client.resource("/v1/health");
    startBoardClient(this.client, cx);
  }

  async close() {
    await this.client.stop();
  }

  render() {
    const t = theme();
    const state = this.client.state;
    const dot = {
      live: t.working,
      starting: t.idle,
      disconnected: t.idle,
      offline: t.blocked,
      unauthorized: t.blocked,
      unconfigured: t.blocked,
      stopped: t.idle,
    }[state.status];
    const health = this.health.data;
    return v_flex()
      .id("dev-feed")
      .size_full()
      .bg(t.surface)
      .text_color(t.foreground)
      .p(12)
      .gap(8)
      .text_size(13)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().w(8).h(8).rounded(4).bg(dot))
          .child(
            div()
              .font_semibold()
              .child(STATUS_TEXT[state.status] ?? state.status),
          )
          .child(
            div()
              .text_color(t.dim)
              .child(state.transport ?? ""),
          ),
      )
      .child(row(t, "Engine", state.url ?? "…"))
      .when(state.error !== null, (el) =>
        el.child(
          div()
            .text_color(t.blocked)
            .child(state.error ?? ""),
        ),
      )
      .when(health !== undefined, (el) =>
        el
          .child(row(t, "Health", `${health.status} · version ${health.version}`))
          .child(row(t, "Started", health.started_at))
          .child(
            row(
              t,
              "Problems",
              `${health.problems.invalid_files.length} invalid files, ` +
                nodeProblems(health.problems.unreachable_nodes),
            ),
          ),
      )
      .when(this.health.error !== null, (el) =>
        el.child(
          div()
            .text_color(t.blocked)
            .child(this.health.error?.message ?? ""),
        ),
      )
      .child(div().text_color(t.muted).child("Latest changes"))
      .child(
        v_flex()
          .gap(2)
          .children(
            state.recentChanges.length === 0
              ? [div().text_color(t.dim).child("none yet")]
              : state.recentChanges.slice(-10).map((change) =>
                  h_flex()
                    .gap(8)
                    .child(div().text_color(t.dim).child(`#${change.seq}`))
                    .child(
                      div().child(`${change.kind} ${change.project ?? ""} ${subjectName(change)}`),
                    )
                    .child(div().text_color(t.dim).child(change.at)),
                ),
          ),
      );
  }
}

function row(t, label, value) {
  return h_flex()
    .gap(8)
    .child(div().w(70).text_color(t.muted).child(label))
    .child(div().flex_1().truncate().child(value));
}

/**
 * The nodes that can't take runs, in words: `unreachable_nodes` lists
 * workers that are reachable but not ready too, with a message starting
 * "not ready:" (D89).
 */
function nodeProblems(nodes) {
  const notReady = nodes.filter((n) => n.message.startsWith("not ready:")).length;
  return `${nodes.length - notReady} unreachable nodes, ${notReady} not ready`;
}

/** The ticket key or schedule id a change names; empty for a whole project or the inbox. */
function subjectName(change) {
  if (change.kind === "ticket") return change.key;
  if (change.kind === "schedule") return change.id;
  return "";
}
