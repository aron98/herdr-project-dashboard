/**
 * The agent page's key bar on phones (§3.4): the keys a phone's keyboard
 * lacks (Esc, Tab, Ctrl, arrows, Enter), as the bytes a terminal sends.
 * Ctrl is a sticky modifier: it applies to the next key that has a Ctrl
 * form, from the bar or the keyboard: an arrow, or a typed character
 * ({@link withCtrl}). Esc, Tab and Enter have none a terminal tells apart,
 * so they are sent as they are and Ctrl stays armed for the next key
 * ({@link barPress}); the Ctrl button keeps showing it.
 */

export type BarKey = "esc" | "tab" | "up" | "down" | "left" | "right" | "enter";

/** The bar's keys in order, with their labels; Ctrl sits after Tab. */
export const BAR_KEYS: readonly { key: BarKey; label: string; name: string }[] = [
  { key: "esc", label: "Esc", name: "Escape" },
  { key: "tab", label: "Tab", name: "Tab" },
  { key: "left", label: "←", name: "Left" },
  { key: "up", label: "↑", name: "Up" },
  { key: "down", label: "↓", name: "Down" },
  { key: "right", label: "→", name: "Right" },
  { key: "enter", label: "⏎", name: "Enter" },
];

const ARROWS: Record<string, string> = { up: "A", down: "B", right: "C", left: "D" };

/**
 * The bytes for a bar key. Arrows follow the terminal's cursor key mode
 * (`ESC O A` in application mode, else `ESC [ A`); with Ctrl they carry the
 * modifier (`ESC [ 1 ; 5 A`).
 */
export function keySequence(
  key: BarKey,
  options: { applicationCursor?: boolean; ctrl?: boolean } = {},
): string {
  switch (key) {
    case "esc":
      return "\x1b";
    case "tab":
      return "\t";
    case "enter":
      return "\r";
    default: {
      const letter = ARROWS[key] as string;
      if (options.ctrl) return `\x1b[1;5${letter}`;
      return options.applicationCursor ? `\x1bO${letter}` : `\x1b[${letter}`;
    }
  }
}

/** Whether a bar key has a Ctrl form: only the arrows do. */
export function takesCtrl(key: BarKey): boolean {
  return key in ARROWS;
}

/**
 * Pressing a bar key: the bytes to send, and whether Ctrl is still armed
 * after it. A key without a Ctrl form leaves Ctrl armed for the next key.
 */
export function barPress(
  key: BarKey,
  options: { applicationCursor?: boolean; ctrl: boolean },
): { data: string; ctrl: boolean } {
  const used = options.ctrl && takesCtrl(key);
  return {
    data: keySequence(key, { applicationCursor: options.applicationCursor ?? false, ctrl: used }),
    ctrl: options.ctrl && !used,
  };
}

/**
 * Typed text with Ctrl held: a letter or one of `@[\]^_` becomes its control
 * character (`c` → ETX), `?` becomes DEL and a space NUL. Text that has no
 * control form, or is longer than one character, is left as it is.
 */
export function withCtrl(data: string): string {
  if (data.length !== 1) return data;
  if (data === "?") return "\x7f";
  if (data === " ") return "\x00";
  const code = data.toUpperCase().charCodeAt(0);
  if (code >= 0x40 && code <= 0x5f) return String.fromCharCode(code & 0x1f);
  return data;
}
