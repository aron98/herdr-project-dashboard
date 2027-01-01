import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { isLaterRun, latestImplementationRun, latestRun } from "./latest-run.ts";
import type { RunKind } from "./run.ts";

const at = (id: string, started_at: string, kind: RunKind = "implement") => ({
  id,
  kind,
  started_at,
});

describe("latest run", () => {
  test("the last one started; on a tie, the greater id", () => {
    const a = at("r_a", "2026-12-01T12:00:00.000Z");
    const b = at("r_b", "2026-12-01T12:00:00.000Z");
    const early = at("r_z", "2026-12-01T11:00:00.000Z");
    expect(isLaterRun(b, a)).toBe(true);
    expect(isLaterRun(a, b)).toBe(false);
    expect(isLaterRun(a, a)).toBe(false);
    expect(isLaterRun(a, early)).toBe(true);
    expect(latestRun([a, b, early])?.id).toBe("r_b");
    expect(latestRun([b, early, a])?.id).toBe("r_b");
    expect(latestRun([])).toBeUndefined();
  });

  test("an implementation run's: other kinds don't count", () => {
    const impl = at("r_1", "2026-12-01T10:00:00.000Z");
    const review = at("r_2", "2026-12-01T11:00:00.000Z", "review");
    expect(latestRun([impl, review])?.id).toBe("r_2");
    expect(latestImplementationRun([impl, review])?.id).toBe("r_1");
    expect(latestImplementationRun([review])).toBeUndefined();
  });

  test("one dropped during its start doesn't hide the run before it", () => {
    const stopped = at("r_1", "2026-12-01T10:00:00.000Z");
    const dropped = { ...at("r_2", "2026-12-01T11:00:00.000Z"), dropped: true as const };
    const again = { ...at("r_3", "2026-12-01T12:00:00.000Z"), dropped: true as const };
    expect(latestRun([stopped, dropped])?.id).toBe("r_1");
    expect(latestImplementationRun([again, stopped, dropped])?.id).toBe("r_1");
    expect(latestRun([dropped, again])?.id).toBe("r_3");
  });

  test("the same run whatever the order", () => {
    const runs = fc.array(
      fc.record({
        id: fc.stringMatching(/^r_[a-c]{1,2}$/),
        kind: fc.constantFrom<RunKind>("implement", "review"),
        started_at: fc.constantFrom("2026-12-01T10:00:00.000Z", "2026-12-01T11:00:00.000Z"),
        dropped: fc.constantFrom(undefined, true as const),
      }),
      { maxLength: 8 },
    );
    fc.assert(
      fc.property(runs, (list) => {
        const reversed = [...list].reverse();
        // Runs with the same id and start are the same run; compare by value.
        const pick = (
          r: { id: string; started_at: string; dropped?: true | undefined } | undefined,
        ) => r && `${r.id}@${r.started_at}${r.dropped ? " dropped" : ""}`;
        expect(pick(latestRun(reversed))).toBe(pick(latestRun(list)));
        expect(pick(latestImplementationRun(reversed))).toBe(pick(latestImplementationRun(list)));
      }),
    );
  });
});
