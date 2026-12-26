/**
 * Every `board` command and subcommand honours `--help` and `-h` (§13.4):
 * it prints its usage and exits with 0 before any file, engine or network
 * action. An unknown option is refused with 2 and the usage.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RUN_ACTIONS } from "@herdr-board/core/run-actions";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import type { CliContext } from "./context.ts";
import { type CliOptions, COMMAND_NAMES, COMMANDS, HELP, main } from "./main.ts";

/** Every command line: `<command>` and each `<command> <subcommand>`. */
const LINES: string[][] = Object.entries(HELP).flatMap(([name, help]) => [
  [name],
  ...Object.keys(help.subcommands ?? {}).map((sub) => [name, sub]),
]);

let home: string;
/** What reached the fake engine, or any of the command's other ways out. */
let actions: string[];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  // A fake engine: every request is recorded.
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      actions.push(`engine ${request.method} ${new URL(request.url).pathname}`);
      return Response.json({});
    },
  });
});

afterAll(() => server.stop(true));

beforeEach(async () => {
  home = await tempDir();
  actions = [];
  // Something already there, to see that nothing changes it.
  await mkdir(join(home, ".config", "herdr-board"), { recursive: true });
  await writeFile(join(home, ".config", "herdr-board", "config.toml"), 'data_dir = "~/data"\n');
});

afterEach(async () => {
  await removeDir(home);
});

/** Records a call to one of the command's ways out, and fails it. */
function record<T>(what: string): T {
  return ((...args: unknown[]) => {
    actions.push(`${what} ${JSON.stringify(args)}`);
    throw new Error(`${what} called`);
  }) as T;
}

async function board(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const options: CliOptions = {
    home,
    cwd: home,
    env: { BOARD_URL: `http://127.0.0.1:${server.port}`, BOARD_TOKEN: "t" },
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    runtime: record<NonNullable<CliContext["runtime"]>>("runtime"),
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      actions.push(`fetch ${String(input instanceof Request ? input.url : input)}`);
      return fetch(input, init);
    }) as typeof fetch,
    ask: record<NonNullable<CliContext["ask"]>>("ask"),
    herdrApp: record<NonNullable<CliContext["herdrApp"]>>("herdr-app"),
    exec: record<NonNullable<CliContext["exec"]>>("exec"),
    spawnBuild: record<NonNullable<CliContext["spawnBuild"]>>("build"),
    addMachine: record<NonNullable<CliContext["addMachine"]>>("hc machine add"),
    webSocket: record<NonNullable<CliContext["webSocket"]>>("websocket"),
    terminal: {
      size: record("terminal size"),
      start: record("terminal start"),
      write: record("terminal write"),
    },
  };
  const code = await main(argv, options);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** Every file and folder under `dir`, with its size and time of change. */
async function snapshot(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true });
  const rows = await Promise.all(
    entries.map(async (entry) => {
      const s = await stat(join(dir, entry));
      return `${entry} ${s.size} ${s.mtimeMs}`;
    }),
  );
  return rows.sort();
}

describe("--help and -h", () => {
  test("the table covers every command", () => {
    expect([...Object.keys(HELP)].sort()).toEqual([...COMMAND_NAMES].sort());
  });

  for (const line of LINES) {
    for (const flag of ["--help", "-h"]) {
      test(`board ${line.join(" ")} ${flag} prints usage and does nothing`, async () => {
        const before = await snapshot(home);
        const result = await board([...line, flag]);
        expect(result.code).toBe(0);
        expect(result.err).toBe("");
        expect(result.out).toStartWith(`Usage: board ${line[0]}`);
        expect(await snapshot(home)).toEqual(before);
        expect(actions).toEqual([]);
      });
    }
  }

  test("the flag works anywhere among the arguments and options", async () => {
    for (const argv of [
      ["init", "--data-dir", join(home, "data"), "--help"],
      ["--help", "init"],
      ["-h", "engine", "install", "--on", "homelab"],
      ["ticket", "new", "p", "--title", "x", "-h"],
      ["inbox", "dismiss", "x", "--help"],
      ["inbox", "--project", "p", "-h"],
    ]) {
      const before = await snapshot(home);
      const result = await board(argv);
      expect(result.code).toBe(0);
      expect(result.out).toStartWith("Usage: board");
      expect(await snapshot(home)).toEqual(before);
    }
    expect(actions).toEqual([]);
  });

  test("a subcommand's help is its own usage", async () => {
    expect((await board(["engine", "install", "--help"])).out).toStartWith(
      "Usage: board engine install",
    );
    expect((await board(["engine", "move", "-h"])).out).toStartWith("Usage: board engine move");
    expect((await board(["init", "--help"])).out).toStartWith("Usage: board init");
  });

  test("an unknown subcommand with --help is refused", async () => {
    const result = await board(["ticket", "frobnicate", "--help"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("unknown command ticket frobnicate");
    expect(result.err).toContain("Usage: board ticket");
  });
});

describe("unknown options", () => {
  for (const line of LINES) {
    for (const option of ["--bogus", "--bogus=1", "-x"]) {
      test(`board ${line.join(" ")} ${option} is refused with 2 and the usage`, async () => {
        const before = await snapshot(home);
        const result = await board([...line, option]);
        expect(result.code).toBe(2);
        expect(result.out).toBe("");
        expect(result.err).toContain("Usage: board");
        expect(result.err).not.toContain("unknown command");
        if (line.length === 2 || !HELP[line[0] as string]?.subcommands) {
          expect(result.err).toContain(option.split("=")[0] as string);
        }
        expect(await snapshot(home)).toEqual(before);
        expect(actions).toEqual([]);
      });
    }
  }
});

describe("subcommands", () => {
  test("one the table doesn't list isn't run, so the help can't miss one that works", async () => {
    for (const [name, help] of Object.entries(HELP)) {
      // `board chat <project>` takes a project there.
      if (!help.subcommands || help.ownArgument) continue;
      const before = await snapshot(home);
      const result = await board([name, "frobnicate"]);
      expect({ name, code: result.code }).toEqual({ name, code: 2 });
      expect(result.err).toContain(`unknown command ${name} frobnicate`);
      expect(await snapshot(home)).toEqual(before);
    }
    expect(actions).toEqual([]);
  });

  test("every subcommand a dispatcher handles is in the table, and every one listed is handled", () => {
    // Dispatchers that check their first argument against a list, not by name.
    const byList: Readonly<Record<string, readonly string[]>> = { run: RUN_ACTIONS };
    for (const [name, command] of Object.entries(COMMANDS)) {
      // The names the dispatcher compares its first argument with.
      const handled = new Set(
        byList[name] ??
          [...command.toString().matchAll(/\b(?:sub|argv\[0\])\s*[!=]==\s*"([\w-]+)"/g)].map(
            (match) => match[1] as string,
          ),
      );
      const listed = Object.keys(HELP[name]?.subcommands ?? {});
      expect({ name, handled: [...handled].sort() }).toEqual({ name, handled: listed.sort() });
    }
  });
});

describe("path options", () => {
  test("refuse a value that is an option, and create nothing", async () => {
    for (const argv of [
      ["init", "--data-dir", "--help"],
      ["init", "--data-dir", "-h"],
      ["init", "--data-dir="],
      ["engine", "start", "--bin", "--help"],
      ["engine", "install", "--on", "homelab", "--bin", "-h"],
      ["ticket", "new", "p", "--title", "t", "--body-file", "--help"],
      ["workflow", "validate", "p", "--file", "--json"],
      ["review", "submit", "P-1", "--file", "-h"],
      ["draft", "submit", "--file", "--help"],
      ["plan", "p", "--prompt-file", "-h"],
      ["nodes", "setup", "--on", "worker", "--bin", "--help"],
    ]) {
      const before = await snapshot(home);
      const result = await board(argv);
      expect({ argv, code: result.code }).toEqual({ argv, code: 2 });
      expect(result.err).toContain("takes a path");
      expect(await snapshot(home)).toEqual(before);
    }
    expect(actions).toEqual([]);
  });
});

describe("board init", () => {
  test("refuses unexpected arguments and changes nothing", async () => {
    const before = await snapshot(home);
    for (const argv of [
      ["init", "extra"],
      ["init", "--data-dir", "d", "more"],
    ]) {
      const result = await board(argv);
      expect(result.code).toBe(2);
      expect(result.err).toContain("unexpected argument");
      expect(result.err).toContain("Usage: board init");
    }
    expect(await snapshot(home)).toEqual(before);
  });
});
