/**
 * The terminal view (§3.4): xterm.js, sized to its box. This module is
 * loaded only by the agent page, so the other pages don't carry xterm.js
 * (the page weight budget leaves the terminal view out).
 *
 * The engine's Content-Security-Policy allows no inline styles (§15), and
 * xterm.js styles its rows with `<style>` elements and ships a stylesheet.
 * So the stylesheet comes in as text, xterm.js gets hidden inert elements
 * where it asks for `<style>` ones (so the policy has nothing to refuse), and
 * their text is applied through a constructed stylesheet, which the policy
 * doesn't cover.
 */
import { FitAddon } from "@xterm/addon-fit";
import { type ITheme, Terminal } from "@xterm/xterm";
import xtermCss from "@xterm/xterm/css/xterm.css" with { type: "text" };

/** The element xterm.js gets where it asks for a `<style>`: hidden, and never applied as CSS. */
export const MIRRORED_STYLE_TAG = "xterm-style";

/** What the agent page needs of the terminal. */
export interface TerminalView {
  readonly cols: number;
  readonly rows: number;
  /** Whether the program asked for application cursor keys (DECCKM). */
  readonly applicationCursor: boolean;
  write(data: Uint8Array | string): void;
  /** Clears the screen and scrollback, before the history comes again. */
  reset(): void;
  /** Sizes the terminal to its box. */
  fit(): void;
  focus(): void;
  /** Text typed or pasted, as the bytes to send. */
  onData(listener: (data: string) => void): void;
  onResize(listener: (size: { cols: number; rows: number }) => void): void;
  dispose(): void;
}

/** Opens a terminal in `box`, following the page's light or dark colours. */
export function openTerminal(box: HTMLElement): TerminalView {
  const doc = box.ownerDocument;
  const styles = mirroredStyles(doc, box);
  const term = new Terminal({
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
    fontSize: 13,
    scrollback: 5000,
    cursorBlink: true,
    theme: themeOf(doc),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  withQuietStyles(doc, () => term.open(box));
  styles.update();
  fit.fit();

  const scheme = doc.defaultView?.matchMedia?.("(prefers-color-scheme: dark)");
  const recolour = () => {
    term.options.theme = themeOf(doc);
  };
  scheme?.addEventListener("change", recolour);

  return {
    get cols() {
      return term.cols;
    },
    get rows() {
      return term.rows;
    },
    get applicationCursor() {
      return term.modes.applicationCursorKeysMode;
    },
    write: (data) => term.write(data),
    reset: () => term.reset(),
    fit: () => {
      try {
        fit.fit();
      } catch {
        // Not laid out (hidden): nothing to fit.
      }
    },
    focus: () => term.focus(),
    onData: (listener) => {
      term.onData(listener);
    },
    onResize: (listener) => {
      term.onResize(listener);
    },
    dispose: () => {
      scheme?.removeEventListener("change", recolour);
      term.dispose();
      styles.dispose();
    },
  };
}

/** The terminal's colours from the page's own (`--bg`, `--fg`, …). */
function themeOf(doc: Document): ITheme {
  const view = doc.defaultView;
  const css = view ? view.getComputedStyle(doc.documentElement) : null;
  const read = (name: string, fallback: string) => css?.getPropertyValue(name).trim() || fallback;
  const background = read("--bg", "#ffffff");
  const foreground = read("--fg", "#1f2328");
  const dark = view?.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  return {
    // xterm.js's own colours are made for a dark background.
    ...(dark ? {} : LIGHT_COLOURS),
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground: read("--line", "#d1d9e0"),
  };
}

/** The 16 colours on a light background, readable on white. */
const LIGHT_COLOURS: ITheme = {
  black: "#24292f",
  red: "#cf222e",
  green: "#116329",
  yellow: "#4d2d00",
  blue: "#0969da",
  magenta: "#8250df",
  cyan: "#1b7c83",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#a40e26",
  brightGreen: "#1a7f37",
  brightYellow: "#633c01",
  brightBlue: "#218bff",
  brightMagenta: "#a475f9",
  brightCyan: "#3192aa",
  brightWhite: "#8c959f",
};

/**
 * Runs `fn` with `document.createElement("style")` giving hidden
 * `<xterm-style>` elements instead. Browsers check a `<style>` element
 * against the policy before anything else (and report it), whatever its
 * `type`; these they leave alone.
 */
function withQuietStyles<T>(doc: Document, fn: () => T): T {
  const hadOwn = Object.hasOwn(doc, "createElement");
  const original = doc.createElement;
  doc.createElement = function (this: Document, tag: string, options?: ElementCreationOptions) {
    if (tag.toLowerCase() !== "style") return original.call(this, tag, options);
    const element = original.call(this, MIRRORED_STYLE_TAG);
    element.hidden = true;
    return element;
  } as Document["createElement"];
  try {
    return fn();
  } finally {
    if (hadOwn) doc.createElement = original;
    else delete (doc as { createElement?: unknown }).createElement;
  }
}

/**
 * xterm.js's stylesheet and the text of its style elements in `box`, as
 * one constructed stylesheet on the document, kept up to date.
 */
function mirroredStyles(doc: Document, box: HTMLElement): { update(): void; dispose(): void } {
  const sheet = new CSSStyleSheet();
  doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
  let applied = "";
  const update = () => {
    const parts = [xtermCss as string];
    for (const style of box.querySelectorAll(MIRRORED_STYLE_TAG))
      parts.push(style.textContent ?? "");
    const text = parts.join("\n");
    if (text === applied) return;
    applied = text;
    sheet.replaceSync(text);
  };
  update();
  const observer = new MutationObserver(update);
  observer.observe(box, { subtree: true, childList: true, characterData: true });
  return {
    update,
    dispose: () => {
      observer.disconnect();
      doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((s) => s !== sheet);
    },
  };
}
