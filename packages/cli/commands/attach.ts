/**
 * `board attach <KEY>` (§7.10): an agent's terminal in this terminal, through
 * the engine's attach WebSocket (`GET /v1/runs/:id/attach`). Keys go to the
 * agent as they are; `ctrl+\` detaches. It needs the human token: run tokens
 * can't attach.
 */
import { AttachReadySchema, BOARD_CONTRACT, inputChunks, type Run } from "@herdr-board/core";
import { agentReachable } from "@herdr-board/core/run-actions";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, EngineClient, engineToken } from "../client.ts";
import type { AttachTerminal, CliContext } from "../context.ts";

export const ATTACH_USAGE = `Usage: board attach <KEY> [--run <id>]

Shows the terminal of the ticket's agent here, through the engine: its
recent history, then the live terminal. Keys go to the agent; ctrl+\\
detaches (the agent keeps running).

--run   Attach to this run of the ticket instead of its latest one with a
        terminal.`;

/** ctrl+\\: detach, as with `hc attach`. */
const DETACH = 0x1c;

export async function attachCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { run: "string" });
  const [key] = positionals(args, ["KEY"], ATTACH_USAGE);
  const client = await EngineClient.connect(context);
  const { runs } = await client.get<{ runs: Run[] }>(
    `/v1/tickets/${encodeURIComponent(key as string)}/runs`,
  );
  const run = pickRun(runs, key as string, args.strings.get("run"));
  const token = await engineToken(context);
  const terminal = context.terminal ?? processTerminal();
  const url = attachUrl(client.url, run.id);
  const open = context.webSocket ?? ((u: string) => new WebSocket(u));
  return attach(open(url), token, terminal, context, run);
}

/** The run to attach to: the one asked for, else the latest with a terminal, unfinished first, then one whose agent rests (§7.8). */
function pickRun(runs: readonly Run[], key: string, id: string | undefined): Run {
  if (id !== undefined) {
    const run = runs.find((r) => r.id === id);
    if (!run) throw new CliError(`${key} has no run ${id}`);
    return run;
  }
  const withTerminal = runs.filter((r) => r.terminal !== null);
  const latest =
    withTerminal.filter((r) => r.ended_at === null).at(-1) ??
    withTerminal.filter(agentReachable).at(-1) ??
    withTerminal.at(-1);
  if (!latest) {
    throw new CliError(
      runs.length === 0 ? `${key} has no runs` : `no run of ${key} has a terminal yet`,
    );
  }
  return latest;
}

/** `ws://` or `wss://` for the engine's `http://` or `https://`. */
export function attachUrl(engine: string, runId: string): string {
  const url = new URL(`/v1/runs/${encodeURIComponent(runId)}/attach`, `${engine}/`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

function attach(
  ws: WebSocket,
  token: string,
  terminal: AttachTerminal,
  context: CliContext,
  run: Run,
): Promise<number> {
  ws.binaryType = "arraybuffer";
  return new Promise((resolve, reject) => {
    let stop: (() => void) | undefined;
    let attached = false;
    let detached = false;
    const finish = (fn: () => void) => {
      stop?.();
      stop = undefined;
      fn();
    };
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ token, contract: BOARD_CONTRACT, ...terminal.size() }));
    });
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        const ready = AttachReadySchema.safeParse(safeJson(event.data));
        if (!ready.success || attached) return;
        attached = true;
        context.err(
          `Attached to ${ready.data.ticket ?? run.ticket} (run ${ready.data.run}, ${ready.data.terminal}); ctrl+\\ detaches`,
        );
        stop = terminal.start(
          (data) => {
            const at = data.indexOf(DETACH);
            // The engine takes messages of up to 4 KiB (§13.2): a paste goes in pieces.
            const send = (bytes: Uint8Array) => {
              for (const chunk of inputChunks(bytes)) ws.send(chunk);
            };
            if (at !== -1) {
              send(data.subarray(0, at));
              detached = true;
              ws.close(1000, "detached");
              return;
            }
            send(data);
          },
          () => ws.send(JSON.stringify({ type: "resize", ...terminal.size() })),
        );
        return;
      }
      terminal.write(new Uint8Array(event.data as ArrayBuffer));
    });
    ws.addEventListener("close", (event) => {
      finish(() => {
        if (detached) {
          context.err("\r\nDetached; the agent keeps running");
          resolve(0);
        } else if (attached && event.code === 1000) {
          context.err(`\r\n${event.reason || "the terminal ended"}`);
          resolve(0);
        } else {
          reject(
            new CliError(
              `can't attach to run ${run.id}: ${event.reason || `the connection closed (${event.code})`}`,
            ),
          );
        }
      });
    });
    ws.addEventListener("error", () => {
      // A close event follows with the reason, if there is one.
    });
  });
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** This process's terminal, in raw mode while attached. */
export function processTerminal(): AttachTerminal {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new UsageError("board attach needs a terminal");
  }
  return {
    size: () => ({ cols: stdout.columns || 80, rows: stdout.rows || 24 }),
    start(onInput, onResize) {
      const data = (chunk: Buffer) => onInput(new Uint8Array(chunk));
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", data);
      stdout.on("resize", onResize);
      return () => {
        stdin.off("data", data);
        stdout.off("resize", onResize);
        stdin.setRawMode(false);
        stdin.pause();
      };
    },
    write: (data) => {
      stdout.write(data);
    },
  };
}
