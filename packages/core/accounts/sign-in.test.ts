/** The sign-in screen of an agent whose login no longer works (§7.8). */
import { describe, expect, test } from "bun:test";
import { showsSignIn, signInReason } from "./sign-in.ts";

const RULE = "─".repeat(60);
const INPUT = `\n${RULE}\n❯ Once fixed, send a message\n${RULE}\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents`;
const PROMPT = "❯ Read .board/ticket.md and do what it says.\n\n";

/** Recorded from Claude Code 2.1.358 (80 columns or so), with an invented login. */
const TIME_LIMIT = ` ▐▛███▛█   Claude Code v2.1.358
▝▜██████▀  Opus 5.6 · Login expired
 ▝▝   ▝▝   ~/.herdr-board/worktrees/dash/DASH-1


${PROMPT}∷ Login reached its time limit · Please run /login
${INPUT}                   Not logged in · run /login`;
/** The same, 48 columns wide, when the server refuses the login. */
const REFUSED = `${PROMPT}∷ Please run /login · API Error: 401 
  OAuth token has expired.
${INPUT}`;
/** Claude Code 2.1.357's sign-in dialog, written down from a worker's screen. */
const LINE = "∷ Login expired · Sign in again to continue";
const DIALOG = `  Login

  Your login expired. Sign in again to continue.

  Select login method:

  ❯ 1. Claude account with subscription
    2. Anthropic Console account
    3. 3rd-party platform

  esc to cancel
`;

describe("showsSignIn", () => {
  for (const [name, text] of [
    ["the login's time limit", TIME_LIMIT],
    ["a login the server refused, wrapped", REFUSED],
    ["the dialog under its message", `${PROMPT}${LINE}\n\n${RULE}\n${DIALOG}`],
    ["the dialog without a rule above it", `${PROMPT}${LINE}\n\n${DIALOG}`],
    ["the dialog alone, in a small terminal", DIALOG],
    ["the message once the dialog was dismissed", `${PROMPT}${LINE}\n${INPUT}`],
  ] as const) {
    test(name, () => expect(showsSignIn("claude", text)).toBe(true));
  }

  for (const [name, text] of [
    ["an agent's question", `${PROMPT}● Which database?\n${INPUT}`],
    ["the agent writes about it", `● ${LINE}\n${INPUT}`],
    ["a tool prints it", `● Bash(cat screen.txt)\n  ⎿  ${LINE}\n     ${DIALOG}\n${INPUT}`],
    ["the session went on", `${LINE}\n\n❯ go on\n\n● Done.\n${INPUT}`],
    ["another error since", `${LINE}\n\n❯ go on\n\n∷ API Error: 500 oops\n${INPUT}`],
    ["another error of the API", `∷ API Error: 500 Please run /login\n${INPUT}`],
    ["a dialog that was answered", `${DIALOG}\n∷ Login successful\n${INPUT}`],
    ["an empty screen", ""],
  ] as const) {
    test(`not: ${name}`, () => expect(showsSignIn("claude", text)).toBe(false));
  }

  test("only Claude Code's is known", () => {
    expect(showsSignIn("opencode", TIME_LIMIT)).toBe(false);
  });
});

test("the reason names the agent, the worker and which login", () => {
  expect(signInReason({ agent: "claude" }, "gpu-box")).toBe(
    "claude on gpu-box is signed out: sign in there (run claude, then /login)",
  );
  expect(signInReason({ agent: "claude", account: "company", sandbox: "omac" }, "gpu-box")).toBe(
    "claude on gpu-box (account company, in its omac sandbox) is signed out: sign in there (run claude, then /login)",
  );
});
