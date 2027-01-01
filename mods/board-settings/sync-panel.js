/**
 * A project's Issue sync (spec §3.1 Settings view, §14): its status with
 * Sync now and Unlink while it is linked, and otherwise the form that links
 * it: a dry run of what the form says, then Link. What is said and sent is in
 * `lib/view-actions.js`, shared with the web board.
 */

import { h_flex, v_flex } from "gpui-base";
import { div } from "gpui-kit";
import { FormFields, formButton, formChips, formRow } from "./lib/board-form.js";
import {
  LINK_FIELD_INFO,
  LINK_FIELDS,
  linkAsking,
  linkBody,
  linkCheck,
  linkChecked,
  linkConfirmation,
  linkDone,
  linkFields,
  linkFormDirty,
  linkProblems,
  linkRequest,
  linkText,
  syncFacts,
  syncFailed,
  syncNowDone,
  syncPath,
  syncPollMs,
  syncProblems,
  unlinkDone,
  unlinkQuestion,
  withoutField,
  wouldLines,
} from "./lib/view-actions.js";

/** @typedef {import("./lib/view-actions.js").LinkField} LinkField */
/** @typedef {import("./lib/view-actions.js").LinkText} LinkText */

const SMALL = 12;

/**
 * What the panel holds of one project: kept while the tab is open, like the
 * edits of the settings.
 *
 * @typedef {object} LinkForm
 * @property {LinkText} text
 * @property {Map<string, string[]>} problems
 * @property {import("./lib/view-actions.js").LinkCheck | null} check The last dry run.
 * @property {import("./lib/view-actions.js").LinkConfirmation | null} asking What linking asks to confirm.
 * @property {string | null} unlinking The repository Unlink asks about.
 * @property {"check" | "link" | "act" | null} busy
 * @property {{ text: string; error: boolean } | null} message
 */

export class SyncPanel {
  /**
   * @param {import("./lib/board-client.js").BoardClient} client
   * @param {{ handle: any; unlinked: (slug: string, cx: any) => void }} host `unlinked`: Unlink is done.
   */
  constructor(client, host) {
    this.client = client;
    this.host = host;
    /** @type {string | null} */
    this.slug = null;
    /** When `poll` last asked, answered or not; at first, when the project was shown. */
    this.polledAt = 0;
    /** @type {Record<string, LinkForm>} */
    this.forms = {};
    // The feed doesn't tell of a sync's start, progress and end: `poll` asks too.
    this.status = client.resource(null, {
      affects: (c) => c.kind === "inbox" || (c.kind === "project" && c.project === this.slug),
    });
    this.fields = new FormFields({
      edit: (field, text, cx) => this.edit(/** @type {LinkField} */ (field), text, cx),
      submit: (cx) => this.dryRun(cx),
      leave: () => host.handle.focus(),
    });
    for (const field of LINK_FIELDS) {
      const { choices, hint } = LINK_FIELD_INFO[field];
      if (choices === undefined) this.fields.add(field, hint);
    }
  }

  release() {
    this.fields.release();
  }

  /** The project shown; `null` on a page of another kind. Loading is the caller's. */
  show(slug) {
    if (slug === this.slug) return;
    this.slug = slug;
    this.polledAt = Date.now();
    this.status.moveTo(slug === null ? null : syncPath(slug));
    if (slug === null) return;
    const { text } = this.form(slug);
    for (const field of LINK_FIELDS) this.fields.show(field, text[field] ?? "");
  }

  /** The project's status, once loaded. */
  sync() {
    return this.status.data?.sync ?? null;
  }

  /** Asks again when it is time to; whether it did. @param {Date} now */
  async poll(now) {
    if (this.slug === null || this.status.loading) return false;
    const asked = Math.max(this.polledAt, this.status.loadedAt?.getTime() ?? 0);
    if (now.getTime() - asked < syncPollMs(this.sync())) return false;
    this.polledAt = now.getTime();
    await this.status.reload();
    return true;
  }

  /** @param {string} slug @returns {LinkForm} */
  form(slug) {
    this.forms[slug] ??= {
      text: {},
      problems: new Map(),
      check: null,
      asking: null,
      unlinking: null,
      busy: null,
      message: null,
    };
    return this.forms[slug];
  }

  /** Whether closing the tab would lose a link form's edits. @param {string} [slug] */
  dirty(slug) {
    const forms = slug === undefined ? Object.values(this.forms) : [this.form(slug)];
    return forms.some((form) => linkFormDirty(form.text));
  }

  clear() {
    this.forms = {};
    for (const field of LINK_FIELDS) this.fields.show(field, "");
  }

  /** @param {LinkField} field @param {string} text */
  edit(field, text, cx) {
    if (this.slug === null) return;
    const form = this.form(this.slug);
    form.text = { ...form.text, [field]: text };
    form.problems = withoutField(form.problems, field);
    form.asking = null;
    form.message = null;
    cx.notify();
  }

  /**
   * One request at a time for a project; its answer goes to that project's
   * form, whichever is shown by then.
   *
   * @param {"check" | "link" | "act"} busy
   * @param {(form: LinkForm, slug: string) => Promise<void>} work
   */
  start(busy, cx, work) {
    const slug = this.slug;
    if (slug === null) return;
    const form = this.form(slug);
    if (form.busy !== null) return;
    form.busy = busy;
    form.message = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await work(form, slug);
        await this.status.reload();
      } finally {
        form.busy = null;
        cx.notify();
      }
    });
  }

  dryRun(cx) {
    this.start("check", cx, async (form, slug) => {
      const { text } = form;
      form.asking = null;
      try {
        const answer = /** @type {any} */ (
          await this.client.request("POST", syncPath(slug, "link"), {
            ...linkBody(text),
            dry_run: true,
          })
        );
        form.check = linkCheck(text, answer.would);
      } catch (error) {
        form.check = null;
        this.refused(form, error, "Not checked");
      }
    });
  }

  /**
   * Links with what the dry run was of, or with exactly what the question
   * asked about.
   *
   * @param {import("./lib/view-actions.js").LinkConfirmation} [answered]
   */
  link(cx, answered) {
    if (this.slug === null) return;
    const { text, check, asking } = this.form(this.slug);
    const current = answered ? linkAsking(text, asking) === answered : linkChecked(text, check);
    if (!current) return cx.notify();
    const request = answered?.request ?? linkRequest(text);
    this.start("link", cx, async (form, slug) => {
      form.asking = null;
      try {
        const answer = /** @type {any} */ (
          await this.client.request("POST", syncPath(slug, "link"), request.body)
        );
        form.text = {};
        form.check = null;
        form.problems = new Map();
        if (this.slug === slug) for (const field of LINK_FIELDS) this.fields.show(field, "");
        form.message = linkDone(slug, answer.sync);
      } catch (error) {
        const confirmation = linkConfirmation(error, request);
        if (confirmation === null) this.refused(form, error, "Not linked");
        else form.asking = linkAsking(form.text, confirmation);
      }
    });
  }

  /** @param {LinkForm} form @param {string} failed */
  refused(form, error, failed) {
    const { message, fields } = linkProblems(error, failed);
    form.problems = fields;
    form.message = { text: message, error: true };
  }

  /** @param {"now" | "unlink"} action */
  act(action, cx) {
    if (action === "unlink" && !this.asksUnlink()) return cx.notify();
    this.start("act", cx, async (form, slug) => {
      form.unlinking = null;
      try {
        await this.client.request("POST", syncPath(slug, action));
        form.message = action === "now" ? syncNowDone(slug) : unlinkDone(slug);
        if (action === "unlink") this.host.unlinked(slug, cx);
      } catch (error) {
        form.message = syncFailed(action === "now" ? "Not synced" : "Not unlinked", error);
      }
    });
  }

  /** Whether Unlink asks about the repository that is linked now. */
  asksUnlink() {
    const repo = this.sync()?.settings?.repo;
    return this.slug !== null && repo !== undefined && this.form(this.slug).unlinking === repo;
  }

  /** Drops the questions about a link that is there by now, or no longer. */
  dropAnswered(form, sync) {
    if (sync.linked) {
      form.asking = null;
      form.check = null;
    }
    if (!this.asksUnlink()) form.unlinking = null;
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  /**
   * @param {string} slug
   * @param {any[]} settings The rows of the `[sync]` settings, shown while linked.
   */
  render(t, slug, settings) {
    const form = this.form(slug);
    const sync = this.sync();
    const error = this.status.error?.message;
    if (sync !== null) this.dropAnswered(form, sync);
    return v_flex()
      .id("issue-sync")
      .gap(8)
      .when(error !== undefined, (el) => el.child(line(t, error ?? "", true)))
      .when(form.message !== null, (el) =>
        el.child(line(t, form.message?.text ?? "", form.message?.error === true)),
      )
      .when(sync === null && error === undefined, (el) => el.child(line(t, "Loading…")))
      .when(sync?.linked === true, (el) =>
        el.child(this.linked(t, slug, sync, form)).children(settings),
      )
      .when(sync?.linked === false, (el) => el.child(this.linkForm(t, form)));
  }

  linked(t, slug, sync, form) {
    return v_flex()
      .gap(6)
      .children(
        syncFacts(sync).map((fact) =>
          h_flex()
            .gap(8)
            .items_start()
            .child(div().w(110).flex_none().text_color(t.muted).child(fact.label))
            .child(
              fact.url === undefined
                ? div()
                    .flex_1()
                    .min_w(0)
                    .text_color(fact.problem ? t.blocked : t.foreground)
                    .child(fact.text)
                : div()
                    .id("sync-repo-link")
                    .text_color(t.accent)
                    .cursor_pointer()
                    .hover((s) => s.underline())
                    .on_click((_e, cx) => cx.open_url(fact.url))
                    .child(fact.text),
            ),
        ),
      )
      .children(syncProblems(sync).map((text) => line(t, text, true)))
      .child(
        form.unlinking !== null
          ? question(
              t,
              "unlink",
              unlinkQuestion(slug, form.unlinking),
              () => {
                form.unlinking = null;
              },
              (cx) => this.act("unlink", cx),
            )
          : h_flex()
              .gap(8)
              .child(
                formButton(t, "sync-now", "Sync now", (cx) => this.act("now", cx), {
                  disabled: form.busy !== null,
                }),
              )
              .child(
                formButton(
                  t,
                  "sync-unlink",
                  "Unlink",
                  (cx) => {
                    form.unlinking = sync.settings?.repo ?? null;
                    cx.notify();
                  },
                  { disabled: form.busy !== null },
                ),
              ),
      );
  }

  /** @param {LinkForm} form @param {LinkField[]} [fields] */
  linkForm(t, form, fields = linkFields(form.text)) {
    const { check, busy } = form;
    const asking = linkAsking(form.text, form.asking);
    const checked = linkChecked(form.text, check);
    return v_flex()
      .gap(8)
      .child(
        line(
          t,
          "Not linked. A link mirrors the tickets as the issues of a GitHub repository, and brings issues and their changes back.",
        ),
      )
      .children(fields.map((field) => this.linkRow(t, form, field)))
      .when(checked, (el) =>
        el.child(
          v_flex()
            .id("link-would")
            .p(8)
            .rounded(4)
            .bg(t.background)
            .text_size(SMALL)
            .children(checked ? wouldLines(check.would).map((text) => div().child(text)) : []),
        ),
      )
      .child(
        asking !== null
          ? question(
              t,
              "link",
              asking.question,
              () => {
                form.asking = null;
              },
              (cx) => this.link(cx, asking),
            )
          : h_flex()
              .gap(8)
              .items_center()
              .child(
                formButton(
                  t,
                  "link-check",
                  busy === "check" ? "Checking…" : "Dry run",
                  (cx) => this.dryRun(cx),
                  { disabled: busy !== null },
                ),
              )
              .child(
                formButton(
                  t,
                  "link",
                  busy === "link" ? "Linking…" : "Link",
                  (cx) => this.link(cx),
                  { primary: true, disabled: busy !== null || !checked },
                ),
              )
              .when(!checked, (el) =>
                el.child(line(t, "Link comes after a dry run of these settings.")),
              ),
      );
  }

  /** @param {LinkForm} form @param {LinkField} field */
  linkRow(t, form, field) {
    const { label, choices } = LINK_FIELD_INFO[field];
    const problems = form.problems.get(field);
    const value = linkText(form.text, field);
    // A request under way is about what was sent: nothing to edit until it answers.
    const control =
      form.busy !== null
        ? div()
            .id(`link-${field}-closed`)
            .pt(4)
            .text_color(t.muted)
            .child(choices?.find((c) => c.value === value)?.name ?? value)
        : choices === undefined
          ? this.fields.control(t, field, problems !== undefined)
          : formChips(
              t,
              `link-${field}`,
              choices.map((c) => ({ value: c.value, label: c.name })),
              (choice) => choice === value,
              (choice, cx) => this.edit(field, choice, cx),
            );
    return formRow(t, label, control, { edited: form.text[field] !== undefined, problems });
  }
}

/** @param {string} text */
function line(t, text, problem = false) {
  return div()
    .min_w(0)
    .text_size(SMALL)
    .text_color(problem ? t.blocked : t.muted)
    .child(text);
}

/**
 * @param {string} id
 * @param {import("./lib/view-actions.js").SyncQuestion} asked
 * @param {() => void} keep
 * @param {(cx: any) => void} act
 */
function question(t, id, asked, keep, act) {
  return h_flex()
    .gap(8)
    .p(8)
    .items_center()
    .rounded(6)
    .border(1)
    .border_color(t.blocked)
    .child(div().flex_1().min_w(0).text_size(SMALL).child(asked.text))
    .child(
      formButton(t, `${id}-keep`, asked.keep, (cx) => {
        keep();
        cx.notify();
      }),
    )
    .child(formButton(t, `${id}-confirm`, asked.act, act, { danger: true }));
}
