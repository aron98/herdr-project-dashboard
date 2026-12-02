/** Task delivery (§7.6) against the fake runtime. */
import { describe, expect, test } from "bun:test";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { Topology } from "../nodes/topology.ts";
import { RuntimeError } from "../runtime/types.ts";
import { deliverTask, keysForText, runArgv, typeVerbatim, waitForIdle } from "./task.ts";

const topology = Topology.fromConfig({
  nodes: { self: { roles: ["control", "worker"] }, "gpu-box": { roles: ["worker"] } },
});
const LABELS = { "board.run": "r_1" };
const send = { task: "send" } as const;

async function started(node = "gpu-box") {
  const runtime = new FakeRuntime({ topology });
  const info = await runtime.start(node, ["claude"], { labels: LABELS });
  return { runtime, terminal: runtime.terminal(info.address), address: info.address };
}

/** Lets pending promises and the fake's event deliveries run. */
async function tick(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("runArgv", () => {
  test("appends the task as the last argument for task = argv", () => {
    expect(runArgv({ argv: ["claude", "--model", "m"], task: "argv" }, "Do it")).toEqual([
      "claude",
      "--model",
      "m",
      "Do it",
    ]);
  });

  test("leaves the command alone for task = send", () => {
    const profile = { argv: ["claude"], task: "send" as const };
    expect(runArgv(profile, "Do it")).toEqual(["claude"]);
    expect(profile.argv).toEqual(["claude"]);
  });
});

describe("keysForText", () => {
  test("presses letters, digits, space and plain punctuation by name", () => {
    expect(keysForText("Yes, go-2 a/b.c")).toEqual([
      "shift+y",
      "e",
      "s",
      ",",
      "space",
      "g",
      "o",
      "-",
      "2",
      "space",
      "a",
      "/",
      "b",
      ".",
      "c",
    ]);
    expect(keysForText(";'=[]\\`")).toEqual([";", "'", "=", "[", "]", "\\", "`"]);
    expect(keysForText("")).toEqual([]);
  });

  test.each(["!", '"', "#", "{", "<", "?", ":", "_", "é", "\n", "\t"])(
    "refuses %p, which hc keys can't type",
    (char) => {
      expect(() => keysForText(`a${char}b`)).toThrow(RuntimeError);
      try {
        keysForText(char);
      } catch (error) {
        expect((error as RuntimeError).kind).toBe("invalid_params");
      }
    },
  );
});

test("typeVerbatim presses the text's keys and Enter, without waiting", async () => {
  const { runtime, terminal, address } = await started();
  terminal.status("blocked", { kind: "question" });
  await typeVerbatim(runtime, address, "Yes");
  await typeVerbatim(runtime, address, "n", { enter: false });
  expect(terminal.pressed).toEqual([["shift+y", "e", "s", "enter"], ["n"]]);
  expect(terminal.sent).toEqual([]);
});

describe("waitForIdle", () => {
  test("resolves at once when the terminal already reports idle", async () => {
    const { runtime, terminal, address } = await started();
    terminal.status("idle");
    await waitForIdle(runtime, address, { labels: LABELS });
  });

  test("waits through working and blocked until idle", async () => {
    const { runtime, terminal, address } = await started();
    let resolved = false;
    const waiting = waitForIdle(runtime, address).then(() => {
      resolved = true;
    });
    await tick();
    terminal.status("working");
    await tick();
    terminal.status("blocked", { kind: "permission" });
    await tick();
    expect(resolved).toBe(false);
    terminal.status("idle");
    await waiting;
    expect(resolved).toBe(true);
  });

  test("rejects when the program ends first", async () => {
    const { runtime, terminal, address } = await started();
    const waiting = waitForIdle(runtime, address);
    await tick();
    terminal.exit(1);
    await expect(waiting).rejects.toMatchObject({ kind: "finished" });
  });

  test("rejects for a finished or unknown terminal", async () => {
    const { runtime, terminal, address } = await started();
    terminal.exit(0);
    await runtime.settle();
    await expect(waitForIdle(runtime, address)).rejects.toMatchObject({ kind: "finished" });
    await expect(waitForIdle(runtime, "gpu-box/t99")).rejects.toMatchObject({
      kind: "not_found",
    });
  });

  test("times out", async () => {
    const { runtime, address } = await started();
    await expect(waitForIdle(runtime, address, { timeoutMs: 20 })).rejects.toMatchObject({
      kind: "timeout",
    });
  });

  test("rejects when the event stream breaks", async () => {
    const { runtime, address } = await started();
    const waiting = waitForIdle(runtime, address);
    await tick();
    runtime.coreDown();
    await expect(waiting).rejects.toBeInstanceOf(RuntimeError);
  });
});

describe("deliverTask", () => {
  test("does nothing for task = argv: the task is in the command", async () => {
    const { runtime, terminal, address } = await started();
    expect(await deliverTask(runtime, address, { task: "argv" }, "Do it")).toBeNull();
    expect(terminal.sent).toEqual([]);
    expect(runtime.callsOf("send")).toEqual([]);
  });

  test("task = send waits for idle, then sends the task", async () => {
    const { runtime, terminal, address } = await started();
    const delivering = deliverTask(runtime, address, send, "Read .board/ticket.md", {
      labels: LABELS,
    });
    await tick();
    terminal.status("working");
    await tick();
    expect(terminal.sent).toEqual([]);
    terminal.status("idle");
    const result = await delivering;
    expect(terminal.sent).toEqual(["Read .board/ticket.md"]);
    expect(result).toMatchObject({ status: "idle" });
    expect(runtime.callsOf("keys")).toEqual([]);
  });

  test("task = send with verbatim text presses keys after idle, not send", async () => {
    const { runtime, terminal, address } = await started();
    const delivering = deliverTask(runtime, address, send, "Go 2", { verbatim: true });
    await tick();
    expect(terminal.pressed).toEqual([]);
    terminal.status("idle");
    expect(await delivering).toBeNull();
    expect(terminal.pressed).toEqual([["shift+g", "o", "space", "2", "enter"]]);
    expect(terminal.sent).toEqual([]);
  });

  test("verbatim text keys can't type fails before waiting", async () => {
    const { runtime, address } = await started();
    await expect(
      deliverTask(runtime, address, send, "Fix it!", { verbatim: true, timeoutMs: 60_000 }),
    ).rejects.toMatchObject({ kind: "invalid_params" });
    expect(runtime.callsOf("keys")).toEqual([]);
  });

  test("doesn't send when the agent never gets idle", async () => {
    const { runtime, terminal, address } = await started();
    terminal.status("working");
    await expect(
      deliverTask(runtime, address, send, "Do it", { timeoutMs: 20 }),
    ).rejects.toMatchObject({ kind: "timeout" });
    expect(terminal.sent).toEqual([]);
  });
});
