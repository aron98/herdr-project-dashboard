/**
 * A fake herdr-core `hc` for tests; never the real one (AGENTS.md).
 *
 * - `hc connect` answers JSON-RPC requests, one per line, with the messages in
 *   the JSON file `$FAKE_HC_ANSWERS` (method → message; the `id` is replaced
 *   by the request's). `events.subscribe` answers with the first line of the
 *   JSONL file `$FAKE_HC_EVENTS`, then sends its other lines and stays open
 *   until stdin closes. Every request is appended to `$FAKE_HC_LOG`.
 *   With `$FAKE_HC_STATUS_LAST`, `server.status` is answered after the
 *   subscription's answer. Two methods test failure: `test.silent` never answers, `test.die` writes
 *   to stderr and exits.
 *   `$FAKE_HC_FAIL` makes the whole connection fail: `exit` exits at once,
 *   before reading or writing anything; `half` reads the first request,
 *   writes half an answer and exits; `garbage` answers every request with a
 *   message herdr-core would never send and stays open until stdin closes.
 * - `hc attach [--history N] [--observe] <t>` echoes what is typed as
 *   `echo:<text>` and detaches on ctrl+\.
 */
import { appendFileSync, readFileSync } from "node:fs";

type Json = Record<string, unknown>;

const [command, ...args] = process.argv.slice(2);

if (command === "connect") await connect();
else if (command === "attach") attach(args);
else {
  process.stderr.write(`fake hc: unsupported command ${command}\n`);
  process.exit(2);
}

async function connect(): Promise<void> {
  const fail = process.env.FAKE_HC_FAIL;
  if (fail === "exit") process.exit(0);
  const answers: Record<string, Json> = process.env.FAKE_HC_ANSWERS
    ? JSON.parse(readFileSync(process.env.FAKE_HC_ANSWERS, "utf8"))
    : {};
  const write = (message: Json) => process.stdout.write(`${JSON.stringify(message)}\n`);
  let buffer = "";
  let deferred: Json | undefined;
  for await (const chunk of process.stdin) {
    buffer += chunk.toString();
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const request = JSON.parse(buffer.slice(0, newline)) as Json;
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (process.env.FAKE_HC_LOG) {
        appendFileSync(process.env.FAKE_HC_LOG, `${JSON.stringify(request)}\n`);
      }
      if (fail === "half") {
        process.stdout.write(`{"jsonrpc":"2.0","id":${request.id},"res`);
        process.exit(0);
      }
      if (fail === "garbage") {
        write({ jsonrpc: "2.0", id: request.id, result: "garbage" });
        continue;
      }
      const method = String(request.method);
      // FAKE_HC_STATUS_LAST: answer server.status only after the next request.
      if (method === "server.status" && process.env.FAKE_HC_STATUS_LAST && !deferred) {
        deferred = { ...(answers[method] as Json), id: request.id };
        continue;
      }
      if (method === "test.silent") continue;
      if (method === "test.die") {
        process.stderr.write("fake hc: lost the core\n");
        process.exit(1);
      }
      if (method === "events.subscribe") {
        const [first, ...rest] = readFileSync(String(process.env.FAKE_HC_EVENTS), "utf8")
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line) as Json);
        write({ ...first, id: request.id });
        if (deferred) write(deferred);
        for (const message of rest) write(message);
        continue;
      }
      const message = answers[method] ?? {
        jsonrpc: "2.0",
        error: {
          code: -32601,
          message: `no answer for ${method}`,
          data: { kind: "invalid_params" },
        },
      };
      write({ ...message, id: request.id });
    }
  }
}

function attach(argv: string[]): void {
  const terminal = argv.at(-1);
  const history = argv[argv.indexOf("--history") + 1];
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdout.write(`attached to ${terminal} history=${history}\r\n`);
  process.stdin.on("data", (data: Buffer) => {
    const text = data.toString();
    if (text.includes("\x1c")) {
      process.stdout.write(`[detached from ${terminal}]\r\n`);
      process.exit(0);
    }
    process.stdout.write(`echo:${text}\r\n`);
  });
}
