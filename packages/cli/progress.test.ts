import { describe, expect, test } from "bun:test";
import { Node } from "./commands/engine-install.ts";
import type { CliContext, ExecOptions } from "./context.ts";
import {
  commandProgress,
  defaultProgressTerminal,
  execWithProgress,
  labelOf,
  Progress,
  type ProgressProcess,
  type ProgressTerminal,
  progressFor,
} from "./progress.ts";

/** A clock the test moves by hand. */
function clock() {
  let at = 0;
  return {
    now: () => at,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

/** Plain lines, as without a terminal. */
function plain(tickMs = 5) {
  const lines: string[] = [];
  const time = clock();
  const progress = new Progress((t) => lines.push(t), undefined, tickMs, time.now);
  return { lines, time, progress };
}

/** A terminal that records what is written to it. */
function tty(tickMs = 5) {
  const writes: string[] = [];
  const lines: string[] = [];
  const time = clock();
  const progress = new Progress(
    (t) => lines.push(t),
    { write: (t) => writes.push(t) },
    tickMs,
    time.now,
  );
  return { writes, lines, time, progress, screen: () => writes.join("") };
}

describe("progress without a terminal", () => {
  test("a step names itself before it starts, and says nothing more when it is quick", async () => {
    const t = plain();
    const seen: string[][] = [];
    const answer = await t.progress.step("Copying board-engine to homelab", async () => {
      seen.push([...t.lines]);
      return 42;
    });
    expect(answer).toBe(42);
    expect(seen).toEqual([["Copying board-engine to homelab…"]]);
    expect(t.lines).toEqual(["Copying board-engine to homelab…"]);
  });

  test("a step inside another is part of it and says nothing of its own", async () => {
    const t = plain();
    await t.progress.step("Waiting for board-engine on homelab", async () => {
      await t.progress.step("Reading the engine's token on homelab", async () => {});
      await t.progress.step("Reading the engine's token on homelab", async () => {});
    });
    await t.progress.step("Starting board-engine on homelab", async () => {});
    expect(t.lines).toEqual([
      "Waiting for board-engine on homelab…",
      "Starting board-engine on homelab…",
    ]);
  });

  test("a step that takes longer than usual says so once, and what it waits for", async () => {
    const t = plain();
    await t.progress.step(
      "Logging in to gpu-box",
      async () => {
        t.time.advance(12_000);
        await Bun.sleep(120);
      },
      { usualMs: 10_000, waitingFor: "gpu-box to answer through its ProxyCommand" },
    );
    expect(t.lines).toEqual([
      "Logging in to gpu-box…",
      "Still logging in to gpu-box after 12 s (it usually takes under 10 s): waiting for gpu-box to answer through its ProxyCommand.",
    ]);
  });

  test("a step that asks the person isn't called slow", async () => {
    const t = plain();
    await t.progress.step(
      "Logging in to gpu-box",
      async () => {
        t.time.advance(60_000);
        await Bun.sleep(60);
      },
      { usualMs: 1_000, interactive: true },
    );
    expect(t.lines).toEqual(["Logging in to gpu-box…"]);
  });

  test("a step that fails ends, and the next one names itself again", async () => {
    const t = plain();
    await expect(
      t.progress.step("Copying board to gpu-box", async () => {
        throw new Error("scp failed");
      }),
    ).rejects.toThrow("scp failed");
    await t.progress.step("Copying board to gpu-box", async () => {});
    expect(t.lines).toEqual(["Copying board to gpu-box…", "Copying board to gpu-box…"]);
  });
});

describe("progress in a terminal", () => {
  test("a spinner with the time so far; a quick step leaves no line", async () => {
    const t = tty();
    await t.progress.step("Making ~/.local/bin on homelab", async () => {
      t.time.advance(400);
      await Bun.sleep(30);
    });
    expect(t.lines).toEqual([]);
    expect(t.writes[0]).toBe("\r\x1b[K⠋ Making ~/.local/bin on homelab… 0 s");
    // It turned, and its line is gone at the end.
    expect(t.writes.some((w) => w.startsWith("\r\x1b[K⠙ "))).toBe(true);
    expect(t.writes.at(-1)).toBe("\r\x1b[K");
  });

  test("a step that took a second or more keeps its line, with the time it took", async () => {
    const t = tty();
    await t.progress.step(
      "Compiling board-engine 1.2.3 for linux-arm64",
      async () => {
        t.time.advance(34_000);
        await Bun.sleep(30);
      },
      { usualMs: 120_000 },
    );
    expect(t.writes.slice(-2)).toEqual([
      "\r\x1b[K",
      "Compiling board-engine 1.2.3 for linux-arm64… (34 s)\n",
    ]);
    expect(t.screen()).toContain("Compiling board-engine 1.2.3 for linux-arm64… 34 s");
  });

  test("a slow step prints its line above the spinner", async () => {
    const t = tty();
    await t.progress.step(
      "Logging in to gpu-box",
      async () => {
        t.time.advance(11_000);
        await Bun.sleep(30);
      },
      { waitingFor: "gpu-box to answer over SSH" },
    );
    expect(t.writes).toContain(
      "Still logging in to gpu-box after 11 s (it usually takes under 10 s): waiting for gpu-box to answer over SSH.\n",
    );
  });

  test("other output takes the spinner away first", async () => {
    const t = tty(1_000);
    let cleared = 0;
    await t.progress.step("Copying board to gpu-box", async () => {
      const before = t.writes.length;
      t.progress.clear();
      cleared = t.writes.length - before;
    });
    expect(cleared).toBe(1);
    // Nothing is drawn now, so nothing is cleared.
    const before = t.writes.length;
    t.progress.clear();
    expect(t.writes.length).toBe(before);
  });

  test("a step that asks the person is a plain line: no spinner over the question", async () => {
    const t = tty();
    await t.progress.step(
      "Logging in to homelab",
      async () => {
        await Bun.sleep(30);
      },
      { interactive: true },
    );
    expect(t.writes).toEqual(["Logging in to homelab…\n"]);
    // One that failed (a refused password) says so on a line of its own.
    const failed = tty();
    await failed.progress.step(
      "Logging in to homelab",
      async () => {
        failed.time.advance(3_000);
        return { code: 255 };
      },
      { interactive: true, failed: (r) => r.code !== 0 },
    );
    expect(failed.writes).toEqual([
      "Logging in to homelab…\n",
      "Logging in to homelab… failed (3 s)\n",
    ]);
  });

  test("a step that failed keeps its line, marked failed, however quick it was", async () => {
    const t = tty();
    await expect(
      t.progress.step("Copying board to gpu-box", async () => {
        t.time.advance(300);
        throw new Error("scp failed");
      }),
    ).rejects.toThrow("scp failed");
    expect(t.writes.slice(-2)).toEqual(["\r\x1b[K", "Copying board to gpu-box… failed (0 s)\n"]);
    // A slow one that failed reads differently from one that succeeded.
    await expect(
      t.progress.step("Logging in to gpu-box", async () => {
        t.time.advance(5_000);
        throw new Error("ssh failed");
      }),
    ).rejects.toThrow("ssh failed");
    expect(t.writes.at(-1)).toBe("Logging in to gpu-box… failed (5 s)\n");
  });

  test("Ctrl+C while the spinner is drawn takes it away; after the step nothing listens", async () => {
    const writes: string[] = [];
    let interrupt: (() => void) | undefined;
    const terminal: ProgressTerminal = {
      write: (t) => writes.push(t),
      onInterrupt: (handler) => {
        interrupt = handler;
        return () => {
          interrupt = undefined;
        };
      },
    };
    const progress = new Progress(() => {}, terminal, 1_000);
    await progress.step("Copying board to gpu-box", async () => {
      expect(interrupt).toBeDefined();
      const before = writes.length;
      interrupt?.();
      expect(writes.slice(before)).toEqual(["\r\x1b[K"]);
    });
    expect(interrupt).toBeUndefined();
  });
});

describe("the terminal progress draws on", () => {
  function fakeProcess(isTTY: boolean | undefined, env: Record<string, string> = {}) {
    const written: string[] = [];
    const listeners: (() => void)[] = [];
    const exits: number[] = [];
    const proc: ProgressProcess = {
      stderr: { ...(isTTY === undefined ? {} : { isTTY }), write: (t: string) => written.push(t) },
      env,
      once: (_signal, listener) => listeners.push(listener),
      off: (_signal, listener) => listeners.splice(listeners.indexOf(listener), 1),
      exit: (code) => {
        exits.push(code);
        return undefined as never;
      },
    };
    return { proc, written, listeners, exits };
  }

  test("standard error when it is a terminal; none when it isn't, or is a dumb one", () => {
    expect(defaultProgressTerminal(fakeProcess(undefined).proc)).toBeUndefined();
    expect(defaultProgressTerminal(fakeProcess(false).proc)).toBeUndefined();
    expect(defaultProgressTerminal(fakeProcess(true, { TERM: "dumb" }).proc)).toBeUndefined();
    const p = fakeProcess(true, { TERM: "xterm-256color" });
    defaultProgressTerminal(p.proc)?.write("⠋ Copying board to gpu-box… 0 s");
    expect(p.written).toEqual(["⠋ Copying board to gpu-box… 0 s"]);
  });

  test("Ctrl+C clears the line, then ends the command with 130; stopping listening removes it", () => {
    const p = fakeProcess(true);
    const terminal = defaultProgressTerminal(p.proc);
    const seen: string[] = [];
    const off = terminal?.onInterrupt?.(() => seen.push("cleared"));
    expect(p.listeners).toHaveLength(1);
    p.listeners[0]?.();
    expect(seen).toEqual(["cleared"]);
    expect(p.exits).toEqual([130]);
    off?.();
    expect(p.listeners).toHaveLength(0);
  });

  test("a board command draws a spinner only when nobody took standard error over", async () => {
    const drawn: string[] = [];
    const terminal = () => ({ write: (t: string) => void drawn.push(t) });
    const lines: string[] = [];
    const step = (progress: Progress) =>
      progress.step("Copying board to gpu-box", async () => {
        await Bun.sleep(5);
      });

    // board run as is: the spinner on the terminal, no plain line.
    await step(commandProgress({}, (t) => lines.push(t), terminal));
    expect(drawn[0]).toBe("\r\x1b[K⠋ Copying board to gpu-box… 0 s");
    expect(lines).toEqual([]);

    // Standard error taken over (as by tests): plain lines through it, no spinner.
    drawn.length = 0;
    const err: string[] = [];
    const push = (t: string) => err.push(t);
    await step(commandProgress({ err: push }, push, terminal));
    expect(drawn).toEqual([]);
    expect(err).toEqual(["Copying board to gpu-box…"]);

    // No terminal: plain lines on standard error.
    await step(
      commandProgress(
        {},
        (t) => lines.push(t),
        () => undefined,
      ),
    );
    expect(lines).toEqual(["Copying board to gpu-box…"]);

    // A progress given is used as it is.
    const given = new Progress(() => {});
    expect(commandProgress({ progress: given }, () => {}, terminal)).toBe(given);
  });
});

describe("programs as steps", () => {
  async function run(argv: string[], options: ExecOptions = {}) {
    const t = plain();
    const exec = execWithProgress(async () => ({ code: 0, stdout: "", stderr: "" }), t.progress);
    await exec(argv, options);
    return t.lines;
  }

  test("ssh and scp name their host and file", async () => {
    expect(
      await run([
        "ssh",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        "-p",
        "22",
        "homelab",
        "sh",
        "-s",
      ]),
    ).toEqual(["Running commands on homelab…"]);
    expect(await run(["ssh", "-q", "--", "ubuntu@gpu-box", "true"])).toEqual([
      "Running commands on ubuntu@gpu-box…",
    ]);
    expect(
      await run(["scp", "-q", "-o", "BatchMode=yes", "/tmp/x/board-engine", "server:.local/bin/x"]),
    ).toEqual(["Copying board-engine to server…"]);
  });

  test("the caller's label wins; a program here without one is quick and silent", async () => {
    expect(await run(["ssh", "homelab", "sh", "-s"], { step: "Logging in to homelab" })).toEqual([
      "Logging in to homelab…",
    ]);
    expect(await run(["sh", "-s"])).toEqual([]);
    expect(await run(["sh", "-s"], { step: "Starting the tunnel on this machine" })).toEqual([
      "Starting the tunnel on this machine…",
    ]);
  });

  test("a slow ssh says it waits for its host", async () => {
    const t = plain();
    const exec = execWithProgress(async () => {
      t.time.advance(15_000);
      await Bun.sleep(120);
      return { code: 0, stdout: "", stderr: "" };
    }, t.progress);
    await exec(["ssh", "gpu-box", "sh", "-s"], { step: "Looking at the worker gpu-box" });
    expect(t.lines).toEqual([
      "Looking at the worker gpu-box…",
      "Still looking at the worker gpu-box after 15 s (it usually takes under 10 s): waiting for gpu-box to answer over SSH.",
    ]);
  });
});

describe("programs that exit with an error", () => {
  /** A terminal, and programs that end with `code` (as `spawnExec`'s do: it never throws). */
  function exiting(code: number, ms = 2_000) {
    const t = tty();
    const exec = execWithProgress(async () => {
      t.time.advance(ms);
      return { code, stdout: "", stderr: "ssh: connect to host gpu-box port 22: timed out" };
    }, t.progress);
    return { ...t, exec };
  }

  test("a login, copy or timeout that exits non-zero ends its line as failed", async () => {
    const t = exiting(255);
    const result = await t.exec(["ssh", "gpu-box", "sh", "-s"], { step: "Logging in to gpu-box" });
    // The result still reaches the caller, which says why.
    expect(result.code).toBe(255);
    expect(t.writes.at(-1)).toBe("Logging in to gpu-box… failed (2 s)\n");
    await t.exec(["scp", "-q", "/tmp/x/board-engine", "server:.local/bin/x"]);
    expect(t.writes.at(-1)).toBe("Copying board-engine to server… failed (2 s)\n");
    // A quick failure keeps its line too.
    const quick = exiting(1, 100);
    await quick.exec(["sh", "-s"], { step: "Starting the tunnel on this machine" });
    expect(quick.writes.at(-1)).toBe("Starting the tunnel on this machine… failed (0 s)\n");
  });

  test("one that succeeds isn't marked failed", async () => {
    const t = exiting(0);
    await t.exec(["ssh", "gpu-box", "sh", "-s"], { step: "Logging in to gpu-box" });
    expect(t.writes.at(-1)).toBe("Logging in to gpu-box… (2 s)\n");
  });

  test("a probe's no is an answer, not a failure; ssh's own failure still is", async () => {
    const no = exiting(1);
    await no.exec(["ssh", "gpu-box", "sh", "-s"], {
      step: "Looking for the tunnel's key on gpu-box",
      mayFail: true,
    });
    expect(no.writes.at(-1)).toBe("Looking for the tunnel's key on gpu-box… (2 s)\n");
    const unreachable = exiting(255);
    await unreachable.exec(["ssh", "gpu-box", "sh", "-s"], {
      step: "Looking for the tunnel's key on gpu-box",
      mayFail: true,
    });
    expect(unreachable.writes.at(-1)).toBe(
      "Looking for the tunnel's key on gpu-box… failed (2 s)\n",
    );
    // Killed at its timeout (SIGTERM: 143), on this machine or over SSH.
    const killed = exiting(143);
    await killed.exec(["sh", "-s"], { step: "Logging in to gpu-box once", mayFail: true });
    expect(killed.writes.at(-1)).toBe("Logging in to gpu-box once… failed (2 s)\n");
  });

  test("through Node: a failed copy's line is failed before its error", async () => {
    const t = exiting(255);
    const node = new Node("server", t.exec);
    await expect(node.copy("/tmp/x/board-engine", ".local/bin/board-engine")).rejects.toThrow(
      "copying /tmp/x/board-engine to server failed",
    );
    expect(t.writes.at(-1)).toBe("Copying board-engine to server… failed (2 s)\n");
    await expect(node.sh("true\n", "making ~/.local/bin")).rejects.toThrow(
      "making ~/.local/bin on server failed",
    );
    expect(t.writes.at(-1)).toBe("Making ~/.local/bin on server… failed (2 s)\n");
  });
});

test("a script's label from what it does", () => {
  expect(labelOf("changing authorized_keys", "homelab")).toBe(
    "Changing authorized_keys on homelab",
  );
  expect(labelOf("hc machine add", "homelab")).toBe("Running hc machine add on homelab");
});

test("without context.progress, a context passed on spread shares its progress", async () => {
  const lines: string[] = [];
  const context = { err: (text: string) => lines.push(text) } as unknown as CliContext;
  await progressFor(context).step("Installing board-engine on server", () =>
    progressFor({ ...context, out: () => {} }).step(
      "Copying board-engine to server",
      async () => {},
    ),
  );
  // The inner step is part of the outer one, as it would be through main's progress.
  expect(lines).toEqual(["Installing board-engine on server…"]);
});
