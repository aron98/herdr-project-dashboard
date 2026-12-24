import { describe, expect, test } from "bun:test";
import { asksFirst, runActionQuestion } from "../run-actions/index.ts";
import {
  draftSets,
  elevationActions,
  elevationQuestion,
  elevationSets,
  type RequestedSet,
  restartedSets,
  runSetsText,
  setAdds,
} from "./views.ts";

const ADDS = {
  read: [],
  write: ["/opt/cache"],
  network: ["mail.example.com"],
  skills: [],
  secrets: ["MAIL"],
  git_push: true,
};
const listed = (name: string, approved_by: string[] = []) => ({
  ...ADDS,
  name,
  description: name,
  builtin: false,
  approved_by,
});
const requested = (set: string, state: RequestedSet["state"]): RequestedSet => ({
  ...ADDS,
  set,
  state,
  by: "human",
  description: "",
});

describe("a draft's sets", () => {
  const asked = [
    { set: "mail", reason: "to send" },
    { set: "gpu", reason: "to train" },
    { set: "nope", reason: "why not" },
  ];

  test("show what they add and whether the project pre-approves them", () => {
    const sets = draftSets(
      asked,
      [listed("mail", ["dash"]), listed("gpu", ["other"])],
      "dash",
      "r_1",
    );
    expect(sets.map((s) => [s.set, s.state])).toEqual([
      ["mail", "pre_approved"],
      ["gpu", "needs_sign_off"],
      ["nope", "unknown"],
    ]);
    expect(sets[0]).toMatchObject({ by: "agent:r_1", reason: "to send", git_push: true });
    expect(setAdds(sets[0] as RequestedSet)).toHaveLength(4);
  });

  test("show by name and reason until the sets are loaded; none for a ticket without", () => {
    expect(draftSets(asked, undefined, "dash", "r_1").map((s) => s.state)).toEqual([
      "needs_sign_off",
      "needs_sign_off",
      "needs_sign_off",
    ]);
    expect(draftSets(undefined, [], "dash", "r_1")).toEqual([]);
  });
});

describe("the sign-off", () => {
  const sets = [requested("mail", "needs_sign_off"), requested("push", "needs_sign_off")];

  test("both actions name the sets shown; what can't be approved offers only Refuse", () => {
    const view = { sets, refusal: null };
    expect(elevationActions(view)).toEqual(["approve", "refuse"]);
    expect(elevationSets(view, "approve")).toEqual(["mail", "push"]);
    expect(elevationQuestion("approve", "DASH-1", ["mail", "push"]).text).toContain(
      "mail and push",
    );
    const refused = { sets, refusal: { code: "needs_ssh_remote", message: "m", sets: ["push"] } };
    expect(elevationActions(refused)).toEqual(["refuse"]);
    expect(elevationSets(refused, "refuse")).toEqual(["push"]);
  });
});

describe("a restart of an elevated run", () => {
  const run = {
    permissions: {
      sets: ["default", "docs", "mail"],
      pre_approved: ["docs"],
      enforced: false,
      elevation: {
        sets: ["mail", "gone"],
        how: "elevation" as const,
        approved_at: "2026-12-01T10:00:00Z",
      },
    },
  };

  test("asks first, naming the elevated sets the ticket still asks for", () => {
    const again = restartedSets(run, [
      requested("mail", "needs_sign_off"),
      requested("docs", "pre_approved"),
      requested("new", "needs_sign_off"),
    ]);
    expect(again).toEqual(["mail"]);
    expect(asksFirst("restart", again)).toBe(true);
    expect(asksFirst("restart", [])).toBe(false);
    expect(runActionQuestion("restart", "DASH-1", true, again).text).toContain("mail");
  });

  test("a run's line names its sets, how each came and that they aren't enforced", () => {
    expect(runSetsText(run)).toBe(
      "sets: default, docs (pre-approved), mail (approved by you) · unenforced",
    );
    expect(runSetsText({})).toBe("");
  });
});
