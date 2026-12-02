import { describe, expect, test } from "bun:test";
import {
  EMPTY_KEYS_RECORD,
  type KeyQuestion,
  type KeysFile,
  keysForPlatform,
  mergeKeys,
  parseKeys,
  sameJson,
  unmergeKeys,
} from "./keys.ts";

const INBOX = "mod.open:board-inbox";
const suggested: KeysFile = {
  global: { "cmd-shift-i": INBOX },
  "mod:board-view": { "cmd-f": "board-view.filter" },
};
const person = (): KeysFile => ({
  global: { "cmd-t": "tab.new", "cmd-w": "tab.close" },
  terminal: { "cmd-c": "terminal.copy" },
});

const never = async (q: KeyQuestion) => {
  throw new Error(`asked about ${q.key}`);
};

describe("mergeKeys", () => {
  test("adds free keys and creates missing sections, recording both", async () => {
    const { keys, record, skipped } = await mergeKeys(
      person(),
      suggested,
      EMPTY_KEYS_RECORD,
      never,
    );
    expect(keys).toEqual({
      global: { "cmd-t": "tab.new", "cmd-w": "tab.close", "cmd-shift-i": INBOX },
      terminal: { "cmd-c": "terminal.copy" },
      "mod:board-view": { "cmd-f": "board-view.filter" },
    });
    expect(record).toEqual({
      keys: [
        { section: "global", key: "cmd-shift-i", action: INBOX },
        { section: "mod:board-view", key: "cmd-f", action: "board-view.filter" },
      ],
      sections: ["mod:board-view"],
    });
    expect(skipped).toEqual([]);
  });

  test("asks before taking a used key, and keeps it on no", async () => {
    const used = person();
    (used.global as Record<string, unknown>)["cmd-shift-i"] = "app.help";
    const questions: KeyQuestion[] = [];
    const no = await mergeKeys(used, suggested, EMPTY_KEYS_RECORD, async (q) => {
      questions.push(q);
      return false;
    });
    expect(questions).toEqual([
      { section: "global", key: "cmd-shift-i", current: "app.help", suggested: INBOX },
    ]);
    expect(no.keys.global?.["cmd-shift-i"]).toBe("app.help");
    expect(no.skipped).toHaveLength(1);
    expect(no.record.keys.map((r) => r.key)).toEqual(["cmd-f"]);

    const yes = await mergeKeys(used, suggested, EMPTY_KEYS_RECORD, async () => true);
    expect(yes.keys.global?.["cmd-shift-i"]).toBe(INBOX);
    expect(yes.record.keys[0]).toEqual({
      section: "global",
      key: "cmd-shift-i",
      action: INBOX,
      previous: "app.help",
    });
  });

  test("a key the person bound to the same action already isn't install's", async () => {
    const had = person();
    (had.global as Record<string, unknown>)["cmd-shift-i"] = INBOX;
    const { keys, record } = await mergeKeys(had, suggested, EMPTY_KEYS_RECORD, never);
    expect(keys.global).toEqual(had.global as Record<string, unknown>);
    expect(record.keys.map((r) => r.key)).toEqual(["cmd-f"]);
  });

  test("running it again changes nothing and asks nothing", async () => {
    const used = person();
    (used.global as Record<string, unknown>)["cmd-shift-i"] = "app.help";
    const first = await mergeKeys(used, suggested, EMPTY_KEYS_RECORD, async () => true);
    const second = await mergeKeys(first.keys, suggested, first.record, never);
    expect(second.keys).toEqual(first.keys);
    expect(second.record).toEqual(first.record);
  });

  test("takes out keys an earlier install set that are no longer suggested", async () => {
    const first = await mergeKeys(person(), suggested, EMPTY_KEYS_RECORD, never);
    const fewer = { global: suggested.global as Record<string, unknown> };
    const second = await mergeKeys(first.keys, fewer, first.record, never);
    expect(second.keys).toEqual({
      ...person(),
      global: { ...person().global, "cmd-shift-i": INBOX },
    });
    expect(second.record.sections).toEqual([]);
  });
});

describe("unmergeKeys", () => {
  test("takes out exactly what merge added, and puts back a taken key", async () => {
    const used = person();
    (used.global as Record<string, unknown>)["cmd-shift-i"] = "app.help";
    const merged = await mergeKeys(used, suggested, EMPTY_KEYS_RECORD, async () => true);
    expect(unmergeKeys(merged.keys, merged.record)).toEqual(used);
  });

  test("leaves a key the person rebound since, and a section that isn't empty", async () => {
    const merged = await mergeKeys(person(), suggested, EMPTY_KEYS_RECORD, never);
    const edited = structuredClone(merged.keys);
    (edited.global as Record<string, unknown>)["cmd-shift-i"] = "app.palette";
    (edited["mod:board-view"] as Record<string, unknown>)["cmd-g"] = "board-view.go";
    expect(unmergeKeys(edited, merged.record)).toEqual({
      ...person(),
      global: { ...person().global, "cmd-shift-i": "app.palette" },
      "mod:board-view": { "cmd-g": "board-view.go" },
    });
  });
});

describe("keysForPlatform", () => {
  test("keeps cmd- on macOS and turns it into ctrl- elsewhere", () => {
    expect(keysForPlatform(suggested, "darwin")).toEqual(suggested);
    expect(keysForPlatform(suggested, "linux")).toEqual({
      global: { "ctrl-shift-i": INBOX },
      "mod:board-view": { "ctrl-f": "board-view.filter" },
    });
  });
});

describe("parseKeys and sameJson", () => {
  test("accepts an object of sections and refuses anything else", () => {
    expect(parseKeys('{"global":{"cmd-t":"tab.new"}}')).toEqual({ global: { "cmd-t": "tab.new" } });
    expect(() => parseKeys("[]")).toThrow("not a JSON object");
    expect(() => parseKeys('{"global":3}')).toThrow("section global");
    expect(() => parseKeys("{")).toThrow();
  });

  test("compares JSON values, order of fields aside", () => {
    expect(sameJson({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(sameJson({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(sameJson([1], { 0: 1 })).toBe(false);
    expect(sameJson({ command: "x", args: {} }, "x")).toBe(false);
  });
});
