/**
 * The web board's notices say what the mods' toasts say (§3.2, §3.4): the
 * title, body and level of `noticeFor` match `toastFor` in
 * `mods/shared/board-toasts.js`, and an item opens on the same ticket tab.
 * The two are kept apart because the mods' file runs in the app with no
 * imports; this test keeps them in step. Outside `src/` so the root
 * `tsconfig.json` (with `allowJs`) checks it.
 */
import { describe, expect, test } from "bun:test";
import { INBOX_KINDS, TOAST_INBOX_KINDS } from "@herdr-board/core";
import * as mod from "../../mods/shared/board-toasts.js";
import { type InboxEntry, noticeFor, ticketTab } from "./src/inbox.ts";

const BASE = { project: "dash", since: "2026-12-01T08:00:00.000Z", rank: 1 };

/** Items of `kind` about a ticket, a draft and a planning run, with and without a reason and title. */
function itemsOf(kind: InboxEntry["kind"]): InboxEntry[] {
  const subjects = [
    { ticket: "DASH-41" },
    { ticket: null, draft: "d_1" },
    { ticket: null, run: "r_1" },
  ];
  const extras = [
    { title: "Show the pulse" },
    { title: null },
    { title: "Show the pulse", reason: "the run failed" },
    { title: "Show the pulse", reason: "due in 2 days" },
  ];
  return subjects.flatMap((subject, i) =>
    extras.map((extra, j) => ({ ...BASE, id: `${kind}-${i}-${j}`, kind, ...subject, ...extra })),
  );
}

describe("the web board's notices and the mods' toasts agree", () => {
  test.each([...TOAST_INBOX_KINDS])("on what a %s item says", (kind) => {
    for (const item of itemsOf(kind)) {
      const notice = noticeFor(item);
      const toast = mod.toastFor(item as Parameters<typeof mod.toastFor>[0]);
      expect({ title: notice.title, body: notice.body ?? undefined, level: notice.level }).toEqual({
        title: toast.title,
        body: toast.body,
        level: toast.level,
      });
    }
  });

  test("on the ticket tab an item opens on", () => {
    for (const kind of INBOX_KINDS) expect(ticketTab(kind)).toBe(mod.ticketTab(kind));
  });
});
