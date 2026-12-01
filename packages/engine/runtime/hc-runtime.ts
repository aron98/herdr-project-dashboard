/**
 * The node runtime on herdr-core (§4.4): every `hc` call the engine makes
 * goes through here. Node names are mapped to herdr-core machines with the
 * {@link Topology}: the control node is herdr-core's own (no `on`), a worker
 * is `on` its machine.
 */
import type { Topology } from "../nodes/topology.ts";
import {
  parseExecResult,
  parseMachines,
  parseNotification,
  parseReadResult,
  parseSendResult,
  parseSnapshotSeq,
  parseTerminal,
  parseTerminals,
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
}

/** herdr-core's own default for `exec`. */
const EXEC_TIMEOUT_SECONDS = 60;
/** Extra time a call gets beyond its program's own timeout. */
const CALL_MARGIN_MS = 15_000;

export class HcRuntime implements NodeRuntime {
  private readonly transport: HcTransport;

  constructor(
    private readonly topology: Topology,
    options: HcRuntimeOptions = {},
  ) {
    this.transport = options.transport ?? new SpawnHcTransport(options);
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
    let seq = filter.since ?? -1;
    const deliver = (message: Json) => {
      if (message.id === 1) {
        // The answer: the snapshot of matching terminals.
        const snapshot = parseSnapshotSeq(message.result);
        seq = Math.max(seq, snapshot);
        listener({
          type: "snapshot",
          seq: snapshot,
          terminals: parseTerminals(message.result, topology),
        });
        return;
      }
      const event = parseNotification(message, topology);
      if (!event || event.type === "heartbeat") return;
      if (event.type === "snapshot") {
        seq = Math.max(seq, event.seq);
        listener(event);
        return;
      }
      if (event.seq <= seq) return;
      seq = event.seq;
      listener(event);
    };
    const subscription = this.transport.subscribe({ labels: filter.labels ?? {} }, (message) => {
      try {
        deliver(message);
      } catch (error) {
        // One unreadable event must not end the stream.
        console.error("node runtime: skipped an event:", error);
      }
    });
    const ready = subscription.result.then(parseSnapshotSeq);
    ready.catch(() => {});
    const closed = subscription.closed.then((error) => (error ? { error } : {}));
    return {
      ready,
      closed,
      get seq() {
        return seq;
      },
      close: () => subscription.close(),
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
    );
    if (info.state === "finished") {
      throw new RuntimeError("finished", `${terminal} has finished`);
    }
    return this.transport.attach(terminal, options);
  }

  async kill(terminal: TerminalAddress): Promise<TerminalInfo> {
    return parseTerminal(await this.transport.call("terminal.kill", { terminal }), this.topology);
  }

  /** `on` for a node: none for the control node, its machine for a worker. */
  private on(node: string): { on?: string } {
    const machine = this.topology.node(node).machine;
    return machine === undefined ? {} : { on: machine };
  }
}
