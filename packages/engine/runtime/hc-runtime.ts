/**
 * The node runtime on herdr-core (§4.4): every `hc` call the engine makes
 * goes through here. Node names are mapped to herdr-core machines with the
 * {@link Topology}: the control node is herdr-core's own (no `on`), a worker
 * is `on` its machine.
 */
import type { Topology } from "../nodes/topology.ts";
import {
  machinePath,
  parseEpoch,
  parseExecResult,
  parseMachines,
  parseNotification,
  parseReadResult,
  parseSendResult,
  parseSnapshotSeq,
  parseTerminal,
  parseTerminals,
  sameEpoch,
} from "./hc-protocol.ts";
import {
  type HcTransport,
  type Json,
  type SpawnHcOptions,
  SpawnHcTransport,
} from "./hc-transport.ts";
import {
  type AttachOptions,
  type AttachSession,
  type CoreEpoch,
  type EventCursor,
  type EventFilter,
  type EventListener,
  type EventStream,
  type ExecOptions,
  type ExecResult,
  type MachineState,
  type NodeRuntime,
  type ReadResult,
  RuntimeError,
  type SendOptions,
  type SendResult,
  type StartOptions,
  type TerminalAddress,
  type TerminalInfo,
} from "./types.ts";

export interface HcRuntimeOptions extends SpawnHcOptions {
  /** How to reach herdr-core; `hc connect` by default. */
  transport?: HcTransport;
  /** Clock in ms, for tests. */
  now?: () => number;
}

/** herdr-core's own default for `exec`. */
const EXEC_TIMEOUT_SECONDS = 60;
/** Extra time a call gets beyond its program's own timeout. */
const CALL_MARGIN_MS = 15_000;

export class HcRuntime implements NodeRuntime {
  private readonly transport: HcTransport;
  private readonly now: () => number;

  constructor(
    private readonly topology: Topology,
    options: HcRuntimeOptions = {},
  ) {
    this.transport = options.transport ?? new SpawnHcTransport(options);
    this.now = options.now ?? Date.now;
  }

  async exec(node: string, argv: string[], options: ExecOptions = {}): Promise<ExecResult> {
    if (argv.length === 0) throw new RuntimeError("invalid_params", "exec needs a program");
    const timeout = options.timeoutSeconds ?? EXEC_TIMEOUT_SECONDS;
    const params: Json = { argv, timeout, ...this.on(node) };
    if (options.cwd !== undefined) params.cwd = options.cwd;
    if (options.env !== undefined) params.env = options.env;
    const result = await this.transport.call("machine.exec", params, {
      timeoutMs: timeout * 1000 + CALL_MARGIN_MS,
    });
    return parseExecResult(result);
  }

  async start(node: string, argv: string[], options: StartOptions = {}): Promise<TerminalInfo> {
    if (argv.length === 0) throw new RuntimeError("invalid_params", "start needs a program");
    const on = this.on(node);
    const params: Json = {
      argv,
      ...on,
      // Kept, in the background, and never a child of the engine's own
      // terminal: it must outlive engine restarts and get no notes (D22).
      keep: true,
      no_parent: true,
      no_notify: true,
      labels: options.labels ?? {},
      env: options.env ?? {},
    };
    if (options.cwd !== undefined) params.cwd = options.cwd;
    if (options.name !== undefined) params.name = options.name;
    const result = await this.transport.call("terminal.run", params);
    return parseTerminal(result, this.topology, on.on);
  }

  async list(node?: string, labels: Record<string, string> = {}): Promise<TerminalInfo[]> {
    const spec = node === undefined ? undefined : this.topology.node(node);
    const result = await this.transport.call("terminal.list", { all: true, labels });
    const terminals = parseTerminals(result, this.topology);
    return spec === undefined ? terminals : terminals.filter((t) => t.node === spec.name);
  }

  async machines(): Promise<MachineState[]> {
    return parseMachines(await this.transport.call("machine.list", {}));
  }

  events(filter: EventFilter, listener: EventListener): EventStream {
    const topology = this.topology;
    let epoch: CoreEpoch | undefined;
    // Only events after the latest snapshot's `seq` follow (herdr-core's
    // contract); anything at or below it is a duplicate.
    let floor = -1;
    let cursor: EventCursor | undefined;
    let closing = false;
    let resolveReady: (cursor: EventCursor) => void = () => {};
    let rejectReady: (error: RuntimeError) => void = () => {};
    const ready = new Promise<EventCursor>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    ready.catch(() => {});
    const snapshot = (seq: number, terminals: TerminalInfo[], restarted: boolean) => {
      if (!epoch) throw new RuntimeError("protocol", "a snapshot came before the server status");
      floor = seq;
      cursor = { epoch, seq };
      listener({ type: "snapshot", seq, terminals, restarted });
    };
    const deliver = (message: Json) => {
      if (message.id === 0) {
        epoch = parseEpoch(message.result, this.now());
        return;
      }
      if (message.id === 1) {
        const seq = parseSnapshotSeq(message.result);
        const previous = filter.cursor;
        const restarted =
          previous !== undefined &&
          epoch !== undefined &&
          (!sameEpoch(previous.epoch, epoch) || previous.seq > seq);
        snapshot(seq, parseTerminals(message.result, topology), restarted);
        if (cursor) resolveReady(cursor);
        return;
      }
      const event = parseNotification(message, topology);
      if (!event || event.type === "heartbeat") return;
      if (event.type === "snapshot") {
        snapshot(event.seq, event.terminals, false);
        return;
      }
      if (event.seq <= floor || !epoch) return;
      floor = event.seq;
      cursor = { epoch, seq: event.seq };
      listener(event);
    };
    const subscription = this.transport.subscribe({ labels: filter.labels ?? {} }, (message) => {
      try {
        deliver(message);
      } catch (error) {
        if (message.id === 0 || message.id === 1) {
          // Without the status or the snapshot the stream is useless.
          rejectReady(
            error instanceof RuntimeError
              ? error
              : new RuntimeError("protocol", `unreadable subscription: ${String(error)}`),
          );
          subscription.close();
          return;
        }
        // One unreadable event must not end the stream.
        console.error("node runtime: skipped an event:", error);
      }
    });
    subscription.result.catch((error: RuntimeError) => rejectReady(error));
    const closed = Promise.all([subscription.closed, ready.catch((error) => error)]).then(
      ([error, readiness]) => {
        if (closing) return {};
        if (error) return { error };
        // A subscription closed because its answer was unreadable.
        if (readiness instanceof RuntimeError) return { error: readiness };
        return {};
      },
    );
    return {
      ready,
      closed,
      get cursor() {
        return cursor;
      },
      close: () => {
        closing = true;
        rejectReady(new RuntimeError("closed", "the event stream was closed"));
        subscription.close();
      },
    };
  }

  async send(
    terminal: TerminalAddress,
    text: string,
    options: SendOptions = {},
  ): Promise<SendResult> {
    const params: Json = { terminal, text };
    if (options.force) params.force = true;
    return parseSendResult(await this.transport.call("terminal.send", params));
  }

  async keys(terminal: TerminalAddress, keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.transport.call("terminal.keys", { terminal, keys });
  }

  async read(terminal: TerminalAddress, lines = 0): Promise<ReadResult> {
    return parseReadResult(await this.transport.call("terminal.read", { terminal, lines }));
  }

  async attach(terminal: TerminalAddress, options: AttachOptions): Promise<AttachSession> {
    // `hc attach` reports a wrong address only on its screen; ask first.
    const info = parseTerminal(
      await this.transport.call("terminal.get", { terminal }),
      this.topology,
      machinePath(terminal),
    );
    if (info.state === "finished") {
      throw new RuntimeError("finished", `${info.address} has finished`);
    }
    return this.transport.attach(terminal, options);
  }

  async kill(terminal: TerminalAddress): Promise<TerminalInfo> {
    return parseTerminal(
      await this.transport.call("terminal.kill", { terminal }),
      this.topology,
      machinePath(terminal),
    );
  }

  async remove(terminal: TerminalAddress): Promise<void> {
    await this.transport.call("terminal.rm", { terminal });
  }

  /** `on` for a node: none for the control node, its machine for a worker. */
  private on(node: string): { on?: string } {
    const machine = this.topology.node(node).machine;
    return machine === undefined ? {} : { on: machine };
  }
}
