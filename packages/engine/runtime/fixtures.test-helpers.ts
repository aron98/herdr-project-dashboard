/**
 * Recorded herdr-core output (fixtures/) and an in-memory transport that
 * answers with it, for unit tests of the adapter.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINE_VERSION } from "../api/health.ts";
import { parseRpcError } from "./hc-protocol.ts";
import type { CallOptions, HcSubscription, HcTransport, Json } from "./hc-transport.ts";
import type { AttachOptions, AttachSession, RuntimeError } from "./types.ts";

const FIXTURES = join(import.meta.dir, "fixtures");

/** Recorded JSON-RPC answers by name (`terminal.run`, `terminal.send.blocked`, …). */
export const ANSWERS: Record<string, Json> = JSON.parse(
  readFileSync(join(FIXTURES, "calls.json"), "utf8"),
);

/** A recorded event subscription: the answer, then the notifications. */
export function recordedEvents(name: "events-local" | "events-remote.constructed"): Json[] {
  return readFileSync(join(FIXTURES, `${name}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Json);
}

export function answer(name: string): Json {
  const message = ANSWERS[name];
  if (!message) throw new Error(`no recorded answer ${name}`);
  return message;
}

export interface RecordedCall {
  method: string;
  params: Json;
  options: CallOptions | undefined;
}

/** How {@link FakeTransport} answers a method. */
export type Reply = string | Error | ((params: Json) => unknown);

/** Answers calls with recorded messages and records what was asked. */
export class FakeTransport implements HcTransport {
  readonly calls: RecordedCall[] = [];
  readonly attached: { terminal: string; options: AttachOptions }[] = [];
  /**
   * The answer to give per method: a recorded answer's name, an error to
   * throw, or a function giving the result for the call's parameters.
   */
  readonly replies = new Map<string, Reply>();
  subscription:
    | { params: Json; push(message: Json): void; end(error?: RuntimeError): void }
    | undefined;

  reply(method: string, with_: Reply): this {
    this.replies.set(method, with_);
    return this;
  }

  async call(method: string, params: Json, options?: CallOptions): Promise<unknown> {
    this.calls.push({ method, params, options });
    const reply = this.replies.get(method) ?? method;
    if (reply instanceof Error) throw reply;
    if (typeof reply === "function") return reply(params);
    const message = answer(reply);
    if ("error" in message) throw parseRpcError(message.error);
    return message.result;
  }

  subscribe(params: Json, onMessage: (message: Json) => void): HcSubscription {
    let resolveResult: (value: unknown) => void = () => {};
    let rejectResult: (error: unknown) => void = () => {};
    const result = new Promise<unknown>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    result.catch(() => {});
    let resolveClosed: (error: RuntimeError | undefined) => void = () => {};
    const closed = new Promise<RuntimeError | undefined>((resolve) => {
      resolveClosed = resolve;
    });
    this.subscription = {
      params,
      push(message) {
        onMessage(message);
        if (message.id === 1) resolveResult(message.result);
      },
      end(error) {
        if (error) rejectResult(error);
        resolveClosed(error);
      },
    };
    return { result, closed, close: () => resolveClosed(undefined) };
  }

  attach(terminal: string, options: AttachOptions): AttachSession {
    this.attached.push({ terminal, options });
    return {
      onData() {},
      write() {},
      resize() {},
      close() {},
      closed: Promise.resolve(),
    };
  }
}

/**
 * A transport whose `machine.exec` answers the node readiness check as a
 * ready worker would; the recorded answer prints something else, which the
 * check can't count as ready (§4.3).
 */
export function readyTransport(): FakeTransport {
  const recorded = answer("machine.exec").result as Record<string, unknown>;
  const stdout = Buffer.from(`board_version=${ENGINE_VERSION}\n`).toString("base64");
  return new FakeTransport().reply("machine.exec", () => ({ ...recorded, stdout }));
}
