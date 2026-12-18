import { describe, expect, test } from "bun:test";
import type { ExecOptions } from "./context.ts";
import { execWithProgress, labelOf, Progress } from "./progress.ts";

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

test("a script's label from what it does", () => {
  expect(labelOf("changing authorized_keys", "homelab")).toBe(
    "Changing authorized_keys on homelab",
  );
  expect(labelOf("hc machine add", "homelab")).toBe("Running hc machine add on homelab");
});
