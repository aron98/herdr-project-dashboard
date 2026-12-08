import { describe, expect, test } from "bun:test";
import { BAR_KEYS, barPress, keySequence, takesCtrl, withCtrl } from "./keys.ts";

describe("the key bar (§3.4)", () => {
  test("has Esc, Tab, the arrows and Enter (Ctrl is added by the page)", () => {
    expect(BAR_KEYS.map((k) => k.key)).toEqual([
      "esc",
      "tab",
      "left",
      "up",
      "down",
      "right",
      "enter",
    ]);
  });
});

describe("keySequence", () => {
  test("Esc, Tab and Enter", () => {
    expect(keySequence("esc")).toBe("\x1b");
    expect(keySequence("tab")).toBe("\t");
    expect(keySequence("enter")).toBe("\r");
  });

  test("arrows follow the cursor key mode", () => {
    expect(keySequence("up")).toBe("\x1b[A");
    expect(keySequence("down")).toBe("\x1b[B");
    expect(keySequence("right")).toBe("\x1b[C");
    expect(keySequence("left")).toBe("\x1b[D");
    expect(keySequence("up", { applicationCursor: true })).toBe("\x1bOA");
    expect(keySequence("left", { applicationCursor: true })).toBe("\x1bOD");
  });

  test("arrows with Ctrl carry the modifier", () => {
    expect(keySequence("left", { ctrl: true })).toBe("\x1b[1;5D");
    expect(keySequence("right", { ctrl: true, applicationCursor: true })).toBe("\x1b[1;5C");
    expect(keySequence("enter", { ctrl: true })).toBe("\r");
  });
});

describe("withCtrl", () => {
  test("letters become control characters, either case", () => {
    expect(withCtrl("c")).toBe("\x03");
    expect(withCtrl("C")).toBe("\x03");
    expect(withCtrl("a")).toBe("\x01");
    expect(withCtrl("z")).toBe("\x1a");
  });

  test("@ [ \\ ] ^ _ ? and space", () => {
    expect(withCtrl("@")).toBe("\x00");
    expect(withCtrl("[")).toBe("\x1b");
    expect(withCtrl("\\")).toBe("\x1c");
    expect(withCtrl("]")).toBe("\x1d");
    expect(withCtrl("^")).toBe("\x1e");
    expect(withCtrl("_")).toBe("\x1f");
    expect(withCtrl("?")).toBe("\x7f");
    expect(withCtrl(" ")).toBe("\x00");
  });

  test("leaves what has no control form, and longer text, as it is", () => {
    expect(withCtrl("1")).toBe("1");
    expect(withCtrl("é")).toBe("é");
    expect(withCtrl("ab")).toBe("ab");
    expect(withCtrl("\x1b[A")).toBe("\x1b[A");
  });
});

describe("barPress", () => {
  test("Ctrl armed, an arrow carries it and disarms it", () => {
    expect(barPress("up", { ctrl: true })).toEqual({ data: "\x1b[1;5A", ctrl: false });
    expect(barPress("up", { ctrl: false, applicationCursor: true })).toEqual({
      data: "\x1bOA",
      ctrl: false,
    });
  });

  test.each(["esc", "tab", "enter"] as const)(
    "Ctrl armed, %s is sent as it is and Ctrl stays armed",
    (key) => {
      expect(barPress(key, { ctrl: true })).toEqual({ data: keySequence(key), ctrl: true });
      expect(takesCtrl(key)).toBe(false);
    },
  );
});
