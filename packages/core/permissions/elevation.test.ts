import { describe, expect, test } from "bun:test";
import type { GlobalConfig } from "../model/config.ts";
import type { Run } from "../model/run.ts";
import {
  approvedGrant,
  askedBy,
  awaitsElevation,
  elevatedRequests,
  elevationActions,
  elevationDone,
  elevationFailed,
  elevationPath,
  elevationQuestion,
  elevationRefusal,
  elevationSets,
  grantElevation,
  grantedPermissions,
  handoffElevation,
  type RequestedSet,
  restartElevation,
  restartedSets,
  runSetsText,
  setAdds,
  setList,
  settledGrant,
} from "./index.ts";

const NOW = new Date("2026-12-01T00:00:00Z");
const global: GlobalConfig = {
  permissions: {
    registries: { network: ["registry.npmjs.org"] },
    mail: { description: "Send mail", skills: ["mail"] },
    push: { git_push: true },
  },
};
const approving = { permissions: { approved: ["registries"] } };
const asks = (...sets: string[]) => ({ permissions: sets });

test("elevated: defined, not pre-approved, not granted", () => {
  const ticket = asks("registries", "mail", "push", "nope");
  expect(elevatedRequests(ticket, global, approving).map((r) => r.set)).toEqual(["mail", "push"]);
  expect(elevatedRequests(ticket, global, approving, ["mail"]).map((r) => r.set)).toEqual(["push"]);
});

describe("grants", () => {
  const grant = approvedGrant(undefined, asks("mail", "push"), ["mail", "push"], NOW);

  test("an approval is added to the one before", () => {
    const first = approvedGrant(undefined, asks("mail", "push"), ["push"], NOW);
    expect(first).toMatchObject({ sets: ["push"], requested: ["mail", "push"] });
    expect(approvedGrant(first, asks("mail", "push"), ["mail"], NOW)).toEqual(grant);
  });

  test("holds while the ticket asks for the same, less a removed set, and lapses otherwise", () => {
    expect(settledGrant(grant, asks("mail", "push"), "todo")).toBe(grant);
    const less = settledGrant(grant, asks("mail"), "todo");
    expect(less).toMatchObject({ sets: ["mail"], requested: ["mail"], asked: [{ set: "mail" }] });
    expect(settledGrant(grant, asks("mail", "push", "registries"), "todo")).toBeUndefined();
    // Swapped: one added, though the number stays.
    expect(settledGrant(grant, asks("mail", "registries"), "todo")).toBeUndefined();
    expect(settledGrant(grant, asks(), "todo")).toBeUndefined();
    expect(settledGrant(grant, asks("mail", "push"), "done")).toBeUndefined();
    expect(settledGrant(grant, asks("mail", "push"), "cancelled")).toBeUndefined();
  });

  test("the run records only the sets that needed it", () => {
    const granted = grantedPermissions(
      "implement",
      asks("push", "registries", "mail"),
      { permissions: { approved: ["registries", "push"] } },
      false,
      grantElevation(grant),
    );
    expect(granted.sets).toEqual(["default", "push", "registries", "mail"]);
    expect(granted.pre_approved).toEqual(["push", "registries"]);
    expect(granted.elevation).toMatchObject({ sets: ["mail"], how: "elevation" });
    // A review run is never elevated.
    expect(
      grantedPermissions("review", asks("mail"), approving, false, grantElevation(grant)).elevation,
    ).toBeUndefined();
  });

  test("a restart grants the run's sets and those approved since, as far as still asked for", () => {
    const run = {
      permissions: {
        sets: ["default", "mail"],
        pre_approved: [],
        enforced: false,
        elevation: grantElevation(approvedGrant(undefined, asks("mail"), ["mail"], NOW)),
      },
    };
    expect(
      restartElevation(run, undefined, asks("mail", "push"), global, approving, NOW),
    ).toMatchObject({ sets: ["mail"], how: "restart" });
    expect(
      restartElevation(run, grant, asks("mail", "push"), global, approving, NOW)?.sets,
    ).toEqual(["mail", "push"]);
    expect(restartElevation(run, undefined, asks("push"), global, approving, NOW)).toBeUndefined();
  });

  test("a hand-off keeps the run's approval, and adds those approved since", () => {
    const own = grantElevation(approvedGrant(undefined, asks("mail"), ["mail"], NOW));
    const run = {
      permissions: { sets: ["default", "mail"], pre_approved: [], enforced: false, elevation: own },
    };
    const plain = { permissions: { sets: ["default"], pre_approved: [], enforced: false } };
    expect(handoffElevation(run, undefined, asks("mail"), global, approving)).toEqual(own);
    // One asked for since isn't approved by it.
    expect(handoffElevation(run, undefined, asks("mail", "push"), global, approving)?.sets).toEqual(
      ["mail"],
    );
    expect(handoffElevation(run, undefined, asks("push"), global, approving)).toBeUndefined();
    const since = approvedGrant(undefined, asks("mail", "push"), ["push"], NOW);
    expect(handoffElevation(run, since, asks("mail", "push"), global, approving)?.sets).toEqual([
      "mail",
      "push",
    ]);
    expect(handoffElevation(plain, undefined, asks("mail"), global, approving)).toBeUndefined();
    expect(handoffElevation(plain, since, asks("push"), global, approving)?.sets).toEqual(["push"]);
    // Pre-approved by now: nothing left to elevate.
    expect(
      handoffElevation(run, undefined, asks("mail"), global, {
        permissions: { approved: ["mail"] },
      }),
    ).toBeUndefined();
  });
});

test("what can't be approved: an unsandboxed profile first, then git_push over HTTPS", () => {
  const https = { repo: "https://example.com/dash.git" };
  const bare = [{ profile: "reviewer", role: "review" }] as const;
  expect(elevationRefusal(["mail"], global, https, [...bare])).toEqual({
    code: "needs_sandbox",
    message: "needs sandboxed profiles: reviewer (review) runs without one",
    sets: ["mail"],
  });
  expect(elevationRefusal(["mail", "push"], global, https, [])).toMatchObject({
    code: "needs_ssh_remote",
    sets: ["push"],
  });
  expect(elevationRefusal(["mail"], global, https, [])).toBeUndefined();
  expect(elevationRefusal([], global, https, [...bare])).toBeUndefined();
});

test("a run that ended to ask goes on while the ticket still asks for some of it", () => {
  const run = {
    kind: "implement",
    state: "stopped",
    elevation_requested: { sets: ["mail", "push"], reason: "x" },
  } as Pick<Run, "kind" | "state" | "elevation_requested">;
  const defined = ["mail", "push"];
  expect(awaitsElevation(run, asks("push"), "active", defined)).toBe(true);
  expect(awaitsElevation(run, asks(), "active", defined)).toBe(false);
  expect(awaitsElevation(run, asks("push"), "review", defined)).toBe(false);
  expect(awaitsElevation(run, { ...asks("push"), agent: "never" }, "active", defined)).toBe(false);
  expect(awaitsElevation(run, asks("push", "gone"), "active", defined)).toBe(false);
  expect(awaitsElevation({ ...run, state: "failed" }, asks("push"), "active", defined)).toBe(false);
});

describe("how the views show it", () => {
  const set = (name: string, fields: Partial<RequestedSet> = {}): RequestedSet => ({
    set: name,
    by: "human",
    state: "needs_sign_off",
    description: "",
    read: [],
    write: [],
    network: [],
    skills: [],
    secrets: [],
    git_push: false,
    ...fields,
  });

  test("what a set adds, and who asked", () => {
    expect(
      setAdds(
        set("all", {
          network: ["a.example", "b.example"],
          read: ["~/r"],
          write: ["~/w"],
          skills: ["mail"],
          secrets: ["s"],
          git_push: true,
        }),
      ),
    ).toEqual([
      "network: a.example, b.example",
      "reads: ~/r",
      "writes, shared with the node: ~/w",
      "skills: mail",
      "secrets: s",
      "pushes to the project's remote",
    ]);
    expect(setAdds(set("none"))).toEqual([]);
    expect(askedBy({ by: "agent:r_1", reason: "to install" })).toBe("asked by run r_1: to install");
    expect(askedBy({ by: "schedule:nightly" })).toBe("asked by schedule nightly");
    expect(askedBy({ by: "human" })).toBe("asked by you");
    expect([[], ["a"], ["a", "b"], ["a", "b", "c"]].map(setList)).toEqual([
      "",
      "a",
      "a and b",
      "a, b and c",
    ]);
  });

  test("the actions: Refuse alone when it can't be approved, about the sets that keep it so", () => {
    const sets = [set("mail"), set("push")];
    const refusal = { code: "needs_ssh_remote", message: "m", sets: ["push"] };
    expect(elevationActions({ refusal: null })).toEqual(["approve", "refuse"]);
    expect(elevationActions({ refusal })).toEqual(["refuse"]);
    expect(elevationSets({ sets, refusal: null }, "refuse")).toEqual(["mail", "push"]);
    expect(elevationSets({ sets, refusal }, "refuse")).toEqual(["push"]);
    expect(elevationPath("DASH-1", "approve")).toBe("/v1/tickets/DASH-1/permissions/approve");
  });

  test("both ask first, naming the sets; the answers name them too", () => {
    expect(elevationQuestion("approve", "DASH-1", ["mail", "push"]).text).toBe(
      "Approve mail and push for DASH-1? Its next run gets them; the run after that asks again.",
    );
    expect(elevationQuestion("refuse", "DASH-1", ["mail"]).text).toBe(
      "Refuse mail for DASH-1? It is removed from the ticket, which then runs without.",
    );
    expect(elevationDone("approve", "DASH-1", ["mail"]).text).toBe(
      "Approved mail for DASH-1's next run.",
    );
    expect(elevationFailed("approve", "DASH-1", { code: "needs_sandbox", message: "no" })).toEqual({
      text: "Couldn't approve DASH-1's permissions: no (needs_sandbox)",
      error: true,
    });
  });

  test("a run's sets, and those a restart grants again", () => {
    const run = {
      permissions: {
        sets: ["default", "registries", "mail"],
        pre_approved: ["registries"],
        enforced: false,
        elevation: { sets: ["mail"], approved_at: NOW.toISOString(), how: "elevation" as const },
      },
      elevation_requested: { sets: ["push"], reason: "to publish" },
    };
    expect(runSetsText(run)).toBe(
      "sets: default, registries (pre-approved), mail (approved by you) · unenforced · ended to ask for push: to publish",
    );
    expect(runSetsText({})).toBe("");
    expect(restartedSets(run, [set("mail"), set("push")])).toEqual(["mail"]);
    expect(restartedSets(run, [set("mail", { state: "pre_approved" })])).toEqual([]);
  });
});
