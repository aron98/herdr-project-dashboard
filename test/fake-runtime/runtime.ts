/**
 * An in-process fake of the node runtime (§4.4) for integration tests: it
 * implements {@link NodeRuntime} without herdr-core, records every call, and
 * simulates nodes, terminals, OSC 7501 status changes, turns, exits, labels
 * and the event stream with its `seq`, as herdr-core does (spike S3 and the
 * recordings in `packages/engine/runtime/fixtures`).
 *
 * Tests drive it from both sides: the engine calls the {@link NodeRuntime}
 * methods, and the test plays the programs, either by hand through
 * {@link FakeTerminal} (`runtime.terminal("t1").status("working")`) or with a
 * {@link FakeProgram} that reacts to being started and typed into.
 *
 * The fake `hc` binary next to this file is the other half: it tests the
 * herdr-core adapter's processes and wire format; this tests what the engine
 * does with a runtime.
 */
import { ENGINE_VERSION } from "../../packages/engine/api/health.ts";
import { READINESS_CHECK } from "../../packages/engine/nodes/service.ts";
import { Topology } from "../../packages/engine/nodes/topology.ts";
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
  type RuntimeEvent,
  type SendOptions,
  type SendResult,
  type StartOptions,
  type TerminalAddress,
  type TerminalForeground,
  type TerminalInfo,
  type TerminalStatus,
} from "../../packages/engine/runtime/types.ts";
import { PROFILE_FACTS, SCRATCH } from "../../packages/engine/sandbox/run-files.ts";

/** One call the engine made, with its arguments as passed. */
export type FakeCall =
  | { op: "exec"; node: string; argv: string[]; options: ExecOptions }
  | { op: "start"; node: string; argv: string[]; options: StartOptions }
  | { op: "list"; node: string | undefined; labels: Record<string, string> }
  | { op: "machines" }
  | { op: "events"; filter: EventFilter }
  | { op: "send"; terminal: TerminalAddress; text: string; options: SendOptions }
  | { op: "keys"; terminal: TerminalAddress; keys: string[] }
  | { op: "read"; terminal: TerminalAddress; lines: number }
  | { op: "attach"; terminal: TerminalAddress; options: AttachOptions }
  | { op: "kill"; terminal: TerminalAddress }
  | { op: "remove"; terminal: TerminalAddress };

export type FakeOp = FakeCall["op"];

/** How a simulated program behaves; every hook is optional. */
export interface FakeProgram {
  /** Called once the terminal runs (after `start` has answered). */
  start?(terminal: FakeTerminal): void | Promise<void>;
  /** Called with text pasted by `send`, before `send` answers. */
  send?(terminal: FakeTerminal, text: string): void | Promise<void>;
  /** Called with keys pressed by `keys`. */
  keys?(terminal: FakeTerminal, keys: string[]): void | Promise<void>;
}

/**
 * Answers `exec`; a partial result is completed with a successful, empty
 * one. The engine's own checks (the node readiness check of §4.3, what a
 * run's sandbox needs, §7.12) are completed as a ready worker answers them,
 * unless the handler gives `stdout`.
 */
export type ExecHandler = (
  node: string,
  argv: string[],
  options: ExecOptions,
) => Partial<ExecResult> | Promise<Partial<ExecResult>>;

export interface FakeRuntimeOptions {
  /** The configured nodes; a single node by default. */
  topology?: Topology;
  /** Clock in ms. */
  now?: () => number;
  /** herdr-core's permanent id. */
  coreId?: string;
  /** The first `seq`; herdr-core's counter is rarely at zero. */
  seq?: number;
}

/**
 * What a node answers the engine's own checks when the handler says nothing
 * of them: a ready worker (§4.3), a scratch folder made, and for an omac run
 * (§7.12) the paths its sandbox profile needs, with `board-bridge` as the
 * one registered skill and every folder of its sets there.
 */
function answered(argv: readonly string[]): string {
  if (argv[3] === READINESS_CHECK) return `board_version=${ENGINE_VERSION}\n`;
  if (argv[3] === SCRATCH) return `/tmp/${argv[4]}\n`;
  if (argv[4] !== PROFILE_FACTS) return "";
  const [worktree = "", clone = "", , name = "", , ...paths] = argv.slice(5);
  return [
    "home=/home/dev",
    `worktree=${worktree}`,
    `git=${clone}/.git`,
    `admin=${clone}/.git/worktrees/${worktree.split("/").at(-1)}`,
    `git_config=/home/dev/.herdr-board/runs/${name}`,
    `skills=${btoa(JSON.stringify({ version: 1, registered: [{ name: "board-bridge" }] }))}`,
    // One named after a variable (`$XDG_DATA_HOME/…`) isn't set there.
    ...paths.flatMap((path, i) =>
      path.startsWith("$") ? [] : [`path=${i} d ${path.replace(/^~/, "/home/dev")}`],
    ),
    "end=yes\n",
  ].join("\n");
}

/** The status that counts turns: each time a program leaves it, its turn goes up. */
const WORKING = "working";

/** herdr-core's error for a terminal it doesn't know. */
function notFound(address: string): RuntimeError {
  return new RuntimeError("not_found", `no terminal "${address}"`, "see `hc ls --all`");
}

/**
 * A simulated terminal. Its methods are what the program in it does: report
 * a status, print, change its labels or foreground, exit.
 */
export class FakeTerminal {
  /** Texts pasted by `send`, in order. */
  readonly sent: string[] = [];
  /** Keys pressed by `keys`, one entry per call. */
  readonly pressed: string[][] = [];
  /** Bytes typed through `attach`, decoded. */
  readonly typed: string[] = [];
  /** What it has printed, line by line; `read` returns it. */
  readonly screen: string[] = [];
  /** Sizes attached sessions asked for with `resize`, in order. */
  readonly resizes: { cols: number; rows: number }[] = [];
  /** @internal Attached sessions' data listeners. */
  readonly painters = new Set<(data: Uint8Array) => void>();
  /** @internal Ends the attached sessions; called when the program ends. */
  readonly detachers = new Set<() => void>();

  constructor(
    private readonly runtime: FakeRuntime,
    /** @internal The live record; read it with {@link info}. */
    readonly record: TerminalInfo,
    /** The environment `start` gave it (not part of herdr-core's record). */
    readonly env: Record<string, string>,
  ) {}

  get address(): TerminalAddress {
    return this.record.address;
  }

  /** A copy of the terminal as `list` would give it. */
  get info(): TerminalInfo {
    return cloneInfo(this.record);
  }

  get live(): boolean {
    return this.record.state === "live";
  }

  /**
   * The program reports its status (OSC 7501); `null` clears it. Leaving
   * `working` counts a turn, sent as a `turn` event after the `status` one.
   */
  status(state: string | null, details: Omit<TerminalStatus, "state"> = {}): this {
    this.assertLive();
    const previous = this.record.status;
    const status = state === null ? null : { ...details, state };
    this.record.status = status;
    this.runtime.emit(this, { type: "status", status: status && { ...status } });
    if (previous?.state === WORKING && status?.state !== WORKING) {
      this.record.turn += 1;
      this.runtime.emit(this, { type: "turn", turn: this.record.turn, state: status?.state ?? "" });
    }
    return this;
  }

  /** The program prints text: it lands on the screen and in attached sessions. */
  print(text: string): this {
    this.assertLive();
    this.screen.push(...text.split("\n"));
    const bytes = new TextEncoder().encode(text);
    for (const paint of this.painters) paint(bytes);
    return this;
  }

  /** Replaces its labels, as `hc label` or the app would. */
  labels(labels: Record<string, string>): this {
    this.assertLive();
    this.record.labels = { ...labels };
    this.runtime.emit(this, { type: "labels", labels: { ...labels } });
    return this;
  }

  /** Another program comes to the foreground; `null` when none is known. */
  foreground(foreground: TerminalForeground | null): this {
    this.assertLive();
    this.runtime.emit(this, { type: "foreground", foreground: foreground && { ...foreground } });
    return this;
  }

  /** The program exits by itself with `code`. */
  exit(code = 0): this {
    this.runtime.finish(this, { exitCode: code, signal: null, reason: "exited" });
    return this;
  }

  /** The terminal ends for another reason (`holder_lost`, a signal, …). */
  end(how: { exitCode?: number | null; signal?: number | null; reason: string }): this {
    this.runtime.finish(this, {
      exitCode: how.exitCode ?? null,
      signal: how.signal ?? null,
      reason: how.reason,
    });
    return this;
  }

  private assertLive(): void {
    if (!this.live) throw new Error(`fake runtime: ${this.address} has finished`);
  }
}

interface Stream {
  filter: EventFilter;
  listener: EventListener;
  queue: RuntimeEvent[];
  draining: boolean;
  cursor: EventCursor | undefined;
  open: boolean;
  /** Settles the stream's `ready`. */
  ready: (cursor: EventCursor) => void;
  fail: (error: RuntimeError) => void;
  end: (result: { error?: RuntimeError }) => void;
}

export class FakeRuntime implements NodeRuntime {
  readonly topology: Topology;
  /** Every call, in order. */
  readonly calls: FakeCall[] = [];
  private readonly now: () => number;
  private readonly coreId: string;
  private epoch: CoreEpoch;
  private seq: number;
  private serial = 0;
  private readonly terminals = new Map<TerminalAddress, FakeTerminal>();
  private readonly machineStates = new Map<string, MachineState>();
  private readonly programs: { match: (argv: string[]) => boolean; program: FakeProgram }[] = [];
  private execHandler: ExecHandler = () => ({});
  private readonly failures = new Map<FakeOp, RuntimeError[]>();
  private readonly streams = new Set<Stream>();
  private readonly pending = new Set<Promise<unknown>>();
  /** Errors thrown by program hooks nobody awaited; {@link settle} rethrows them. */
  private readonly hookErrors: unknown[] = [];
  private down: RuntimeError | undefined;
  /** Terminals of machines that aren't connected, as they were when they last were. */
  private readonly stale = new Map<string, TerminalInfo[]>();

  constructor(options: FakeRuntimeOptions = {}) {
    this.topology = options.topology ?? Topology.fromConfig();
    this.now = options.now ?? Date.now;
    this.coreId = options.coreId ?? "fake0core0id";
    this.seq = options.seq ?? 100;
    this.epoch = { id: this.coreId, pid: 1000, startedMs: this.now() };
    for (const node of this.topology.nodes) {
      if (node.machine === undefined) continue;
      this.machineStates.set(node.machine, {
        name: node.machine,
        state: "connected",
        why: null,
        target: `dev@${node.machine}`,
        via: false,
        host: node.machine,
        version: "0.1.22",
      });
    }
  }

  // ── Controls for tests ──────────────────────────────────────────────────────

  /** Runs `program` in terminals whose argv matches (the first argument, or a predicate). */
  program(match: string | ((argv: string[]) => boolean), program: FakeProgram): this {
    const test = typeof match === "string" ? (argv: string[]) => argv[0] === match : match;
    this.programs.unshift({ match: test, program });
    return this;
  }

  /** Answers `exec` calls. */
  onExec(handler: ExecHandler): this {
    this.execHandler = handler;
    return this;
  }

  /** Makes the next call of `op` fail with `error` (queued: call it again for more). */
  failNext(op: FakeOp, error: RuntimeError): this {
    const queue = this.failures.get(op) ?? [];
    queue.push(error);
    this.failures.set(op, queue);
    return this;
  }

  /**
   * Sets a worker machine's line (`connected`, `connecting`, `needs_login`,
   * `unreachable`). Calls on a node whose machine isn't connected fail
   * `unavailable`, snapshots leave its terminals out, and `list` gives them
   * as they were when it was last connected, without failing, as the
   * adapter does (stale, spike S3); `list` without a node leaves them out. Its
   * terminals' changes send no events. When it connects again, open streams
   * get a fresh snapshot, as after a reconnect: changes in between are seen
   * only there (§7.8 reconciliation).
   */
  machine(name: string, state: string, why: string | null = null): this {
    const current = this.machineStates.get(name);
    const was = current?.state === "connected";
    this.machineStates.set(name, {
      name,
      state,
      why,
      target: current?.target ?? `dev@${name}`,
      via: current?.via ?? false,
      host: current?.host ?? name,
      version: current?.version ?? "0.1.22",
    });
    if (was && state !== "connected") {
      this.stale.set(
        name,
        [...this.terminals.values()].filter((t) => t.record.machine === name).map((t) => t.info),
      );
    }
    if (state === "connected") this.stale.delete(name);
    if (!was && state === "connected") this.missed();
    return this;
  }

  /** herdr-core no longer knows the machine (`machine_unknown`). */
  forgetMachine(name: string): this {
    this.machineStates.delete(name);
    return this;
  }

  /**
   * The control node's herdr-core stops answering: every call fails
   * `unavailable` and event streams end with that error. {@link coreUp} undoes it.
   */
  coreDown(message = "herdr-core is not running"): this {
    this.down = new RuntimeError("unavailable", message, "start it with `hc server start`");
    this.endStreams(this.down);
    return this;
  }

  coreUp(): this {
    this.down = undefined;
    return this;
  }

  /**
   * herdr-core restarts (`hc update`, a reboot): a new process whose `seq`
   * starts again low. Event streams end with an error; kept terminals stay.
   */
  restartCore(seq = 1): this {
    this.endStreams(new RuntimeError("unavailable", "herdr-core restarted"));
    this.epoch = { id: this.coreId, pid: this.epoch.pid + 1, startedMs: this.now() };
    this.seq = seq;
    return this;
  }

  /**
   * herdr-core dropped events for slow subscribers (`missed`): every open
   * stream gets a fresh snapshot.
   */
  missed(): this {
    for (const stream of this.streams) this.sendSnapshot(stream, false);
    return this;
  }

  /** A terminal by address, live or finished. */
  terminal(address: TerminalAddress): FakeTerminal {
    const terminal = this.terminals.get(address);
    if (!terminal) throw new Error(`fake runtime: no terminal ${address}`);
    return terminal;
  }

  /** Every terminal, in the order they started. */
  allTerminals(): FakeTerminal[] {
    return [...this.terminals.values()];
  }

  /** The calls of one kind. */
  callsOf<Op extends FakeOp>(op: Op): Extract<FakeCall, { op: Op }>[] {
    return this.calls.filter((c): c is Extract<FakeCall, { op: Op }> => c.op === op);
  }

  /** The current herdr-core process and `seq`. */
  get core(): EventCursor {
    return { epoch: { ...this.epoch }, seq: this.seq };
  }

  /**
   * Waits until every event is delivered and every program hook has returned.
   * Rejects with the first error a `start` hook threw (a broken simulated
   * program, or a failed `expect` in one), so it can't fail silently.
   */
  async settle(): Promise<void> {
    for (let round = 0; round < 1000; round++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const busy = this.pending.size > 0 || [...this.streams].some((s) => s.queue.length > 0);
      if (!busy) {
        if (this.hookErrors.length > 0) {
          const [first] = this.hookErrors.splice(0);
          throw first;
        }
        return;
      }
      await Promise.allSettled([...this.pending]);
    }
    throw new Error("fake runtime: never settled (a program keeps itself busy)");
  }

  // ── NodeRuntime ─────────────────────────────────────────────────────────────

  async exec(node: string, argv: string[], options: ExecOptions = {}): Promise<ExecResult> {
    this.calls.push({ op: "exec", node, argv: [...argv], options: { ...options } });
    this.check("exec");
    if (argv.length === 0) throw new RuntimeError("invalid_params", "exec needs a program");
    this.reach(node);
    const result = await this.execHandler(node, argv, options);
    return {
      code: 0,
      signal: null,
      stdout: answered(argv),
      stderr: "",
      timedOut: false,
      truncated: false,
      ms: 1,
      ...result,
    };
  }

  async start(node: string, argv: string[], options: StartOptions = {}): Promise<TerminalInfo> {
    this.calls.push({ op: "start", node, argv: [...argv], options: structuredClone(options) });
    this.check("start");
    if (argv.length === 0) throw new RuntimeError("invalid_params", "start needs a program");
    const machine = this.reach(node);
    if (options.name !== undefined) {
      if (!/^[a-z0-9_-]{1,32}$/.test(options.name)) {
        throw new RuntimeError("invalid_params", `bad terminal name "${options.name}"`);
      }
      const taken = [...this.terminals.values()].some(
        (t) => t.live && t.record.name === options.name && t.record.machine === machine,
      );
      if (taken) throw new RuntimeError("invalid_params", `name "${options.name}" is taken`);
    }
    this.serial += 1;
    const local = `t${this.serial.toString(36)}`;
    const address = machine === undefined ? local : `${machine}/${local}`;
    const record: TerminalInfo = {
      address,
      node: this.topology.locate(address).node,
      machine,
      name: options.name ?? null,
      labels: { ...(options.labels ?? {}) },
      argv: [...argv],
      cwd: options.cwd ?? "/home/dev",
      state: "live",
      status: null,
      turn: 0,
      parent: null,
      pid: 4000 + this.serial,
      exitCode: null,
      signal: null,
      reason: null,
      createdMs: this.now(),
      finishedMs: null,
    };
    const terminal = new FakeTerminal(this, record, { ...(options.env ?? {}) });
    this.terminals.set(address, terminal);
    this.emit(terminal, { type: "created", info: cloneInfo(record) });
    const program = this.programs.find((p) => p.match(argv))?.program;
    if (program?.start) {
      const hook = program.start.bind(program);
      // After `start` has answered, as the program runs on its own.
      this.track(
        later()
          .then(() => (terminal.live ? hook(terminal) : undefined))
          .catch((error: unknown) => {
            this.hookErrors.push(error);
          }),
      );
    }
    return cloneInfo(record);
  }

  async list(node?: string, labels: Record<string, string> = {}): Promise<TerminalInfo[]> {
    this.calls.push({ op: "list", node, labels: { ...labels } });
    this.check("list");
    const only = node === undefined ? undefined : this.topology.node(node);
    if (only?.machine !== undefined && !this.connected(only.machine)) {
      // herdr-core answers from what it last heard (spike S3); the adapter doesn't check.
      return (this.stale.get(only.machine) ?? [])
        .filter((t) => matches(t.labels, labels))
        .map(cloneInfo);
    }
    return [...this.terminals.values()]
      .map((t) => t.record)
      .filter((t) => (only === undefined ? this.connected(t.machine) : t.node === only.name))
      .filter((t) => matches(t.labels, labels))
      .map(cloneInfo);
  }

  async machines(): Promise<MachineState[]> {
    this.calls.push({ op: "machines" });
    this.check("machines");
    return [...this.machineStates.values()].map((m) => ({ ...m }));
  }

  events(filter: EventFilter, listener: EventListener): EventStream {
    this.calls.push({ op: "events", filter: structuredClone(filter) });
    let end: (result: { error?: RuntimeError }) => void = () => {};
    const closed = new Promise<{ error?: RuntimeError }>((resolve) => {
      end = resolve;
    });
    const stream: Stream = {
      filter,
      listener,
      queue: [],
      draining: false,
      cursor: undefined,
      open: true,
      ready: () => {},
      fail: () => {},
      end: (result) => {
        if (!stream.open) return;
        stream.open = false;
        stream.fail(new RuntimeError("closed", "the event stream was closed"));
        stream.queue.length = 0;
        this.streams.delete(stream);
        end(result);
      },
    };
    let ready: Promise<EventCursor>;
    const failure = this.down ?? this.failures.get("events")?.shift();
    if (failure) {
      ready = Promise.reject(failure);
      stream.end({ error: failure });
    } else {
      // Resolved when the first snapshot has been delivered (see `enqueue`).
      ready = this.track(
        new Promise<EventCursor>((resolve, reject) => {
          stream.ready = resolve;
          stream.fail = reject;
        }),
      );
      this.streams.add(stream);
      const previous = filter.cursor;
      const restarted =
        previous !== undefined &&
        (previous.epoch.id !== this.epoch.id ||
          previous.epoch.pid !== this.epoch.pid ||
          previous.seq > this.seq);
      this.sendSnapshot(stream, restarted);
    }
    ready.catch(() => {});
    return {
      ready,
      closed,
      get cursor() {
        return stream.cursor;
      },
      close: () => stream.end({}),
    };
  }

  async send(
    terminal: TerminalAddress,
    text: string,
    options: SendOptions = {},
  ): Promise<SendResult> {
    this.calls.push({ op: "send", terminal, text, options: { ...options } });
    this.check("send");
    const target = this.live(terminal);
    if (target.record.status?.state === "blocked" && !options.force) {
      throw new RuntimeError(
        "blocked",
        `${terminal} is blocked (waiting)`,
        `typing would answer its dialog; read its screen first (hc read ${terminal}), or --force`,
      );
    }
    const turn = target.record.turn;
    target.sent.push(text);
    target.screen.push(...text.split("\n"));
    const program = this.programFor(target);
    if (program?.send) await this.track(Promise.resolve(program.send(target, text)));
    const status = target.record.status?.state ?? null;
    return { turn, status, started: status === null ? null : status === WORKING };
  }

  async keys(terminal: TerminalAddress, keys: string[]): Promise<void> {
    this.calls.push({ op: "keys", terminal, keys: [...keys] });
    this.check("keys");
    if (keys.length === 0) return;
    const target = this.live(terminal);
    target.pressed.push([...keys]);
    const program = this.programFor(target);
    if (program?.keys) await this.track(Promise.resolve(program.keys(target, keys)));
  }

  async read(terminal: TerminalAddress, lines = 0): Promise<ReadResult> {
    this.calls.push({ op: "read", terminal, lines });
    this.check("read");
    const target = this.find(terminal);
    return { text: target.screen.join("\n"), complete: true };
  }

  async attach(terminal: TerminalAddress, options: AttachOptions): Promise<AttachSession> {
    this.calls.push({ op: "attach", terminal, options: { ...options } });
    this.check("attach");
    const target = this.find(terminal);
    if (!target.live) throw new RuntimeError("finished", `${terminal} has finished`);
    let resolveClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const painters: ((data: Uint8Array) => void)[] = [];
    const paint = (data: Uint8Array) => {
      for (const listener of painters) listener(data);
    };
    target.painters.add(paint);
    const decoder = new TextDecoder();
    const detach = () => {
      target.painters.delete(paint);
      target.detachers.delete(detach);
      resolveClosed();
    };
    target.detachers.add(detach);
    return {
      onData: (listener) => {
        painters.push(listener);
      },
      write: (data) => {
        if (options.observe) return;
        target.typed.push(typeof data === "string" ? data : decoder.decode(data));
      },
      resize: (cols, rows) => {
        if (!options.observe) target.resizes.push({ cols, rows });
      },
      close: detach,
      closed,
    };
  }

  async kill(terminal: TerminalAddress): Promise<TerminalInfo> {
    this.calls.push({ op: "kill", terminal });
    this.check("kill");
    const target = this.find(terminal);
    // herdr-core hangs the program up (SIGHUP), as recorded.
    if (target.live) this.finish(target, { exitCode: null, signal: 1, reason: "killed" });
    return target.info;
  }

  async remove(terminal: TerminalAddress): Promise<void> {
    this.calls.push({ op: "remove", terminal });
    this.check("remove");
    const target = this.find(terminal);
    if (target.live) throw new RuntimeError("live", `${terminal} is still running`);
    this.terminals.delete(terminal);
    this.emit(target, { type: "other", kind: "removed", data: null });
  }

  // ── Internals ───────────────────────────────────────────────────────────────

  /** @internal Sends a change of `terminal` to the streams it matches. */
  emit(terminal: FakeTerminal, change: Change): void {
    this.seq += 1;
    const event = {
      ...change,
      seq: this.seq,
      terminal: terminal.address,
      node: terminal.record.node,
    } as RuntimeEvent;
    // herdr-core can't hear from a machine it isn't connected to.
    if (!this.connected(terminal.record.machine)) return;
    for (const stream of this.streams) {
      if (matches(terminal.record.labels, stream.filter.labels ?? {})) this.enqueue(stream, event);
    }
  }

  /** @internal Ends a terminal: its status clears, then it finishes (as recorded). */
  finish(
    terminal: FakeTerminal,
    how: { exitCode: number | null; signal: number | null; reason: string },
  ): void {
    if (!terminal.live) throw new Error(`fake runtime: ${terminal.address} has already finished`);
    if (terminal.record.status !== null) terminal.status(null);
    const record = terminal.record;
    record.state = "finished";
    record.exitCode = how.exitCode;
    record.signal = how.signal;
    record.reason = how.reason;
    record.finishedMs = this.now();
    // Attached streams end with the program, as `hc attach` does.
    for (const detach of [...terminal.detachers]) detach();
    this.emit(terminal, {
      type: "finished",
      exitCode: how.exitCode,
      signal: how.signal,
      reason: how.reason,
      finishedMs: record.finishedMs,
    });
  }

  private sendSnapshot(stream: Stream, restarted: boolean): void {
    const terminals = [...this.terminals.values()]
      .map((t) => t.record)
      .filter((t) => this.connected(t.machine) && matches(t.labels, stream.filter.labels ?? {}))
      .map(cloneInfo);
    this.enqueue(stream, { type: "snapshot", seq: this.seq, terminals, restarted });
  }

  private enqueue(stream: Stream, event: RuntimeEvent): void {
    stream.queue.push(event);
    if (stream.draining) return;
    stream.draining = true;
    // Later, in order, as events arrive from herdr-core: never before the
    // call that caused them has answered.
    setTimeout(() => {
      while (stream.open && stream.queue.length > 0) {
        const next = stream.queue.shift() as RuntimeEvent;
        stream.cursor = { epoch: { ...this.epoch }, seq: next.seq };
        try {
          stream.listener(next);
        } catch (error) {
          console.error("fake runtime: an event listener threw:", error);
        }
        if (next.type === "snapshot") stream.ready(stream.cursor);
      }
      stream.draining = false;
    }, 0);
  }

  private endStreams(error: RuntimeError): void {
    for (const stream of [...this.streams]) stream.end({ error });
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    const done = () => this.pending.delete(promise);
    promise.then(done, done);
    return promise;
  }

  /** Throws a queued failure, or `unavailable` while herdr-core is down. */
  private check(op: FakeOp): void {
    if (this.down) throw this.down;
    const failure = this.failures.get(op)?.shift();
    if (failure) throw failure;
  }

  /** The node's machine, if it can be reached now; throws as herdr-core would. */
  private reach(node: string): string | undefined {
    const machine = this.topology.node(node).machine;
    if (machine === undefined) return undefined;
    const state = this.machineStates.get(machine);
    if (!state) {
      throw new RuntimeError(
        "machine_unknown",
        `unknown machine "${machine}"`,
        "no machines yet: hc machine add <ssh-target>",
      );
    }
    if (state.state !== "connected") {
      throw new RuntimeError(
        "unavailable",
        `machine ${machine} is ${state.state}${state.why ? `: ${state.why}` : ""}`,
      );
    }
    return machine;
  }

  private connected(machine: string | undefined): boolean {
    return machine === undefined || this.machineStates.get(machine)?.state === "connected";
  }

  private find(address: TerminalAddress): FakeTerminal {
    const terminal = this.terminals.get(address);
    if (!terminal) throw notFound(address);
    return terminal;
  }

  private live(address: TerminalAddress): FakeTerminal {
    const terminal = this.find(address);
    if (!terminal.live) throw new RuntimeError("finished", `${address} has finished`);
    return terminal;
  }

  private programFor(terminal: FakeTerminal): FakeProgram | undefined {
    return this.programs.find((p) => p.match(terminal.record.argv))?.program;
  }
}

interface EventBaseFields {
  seq: number;
  terminal: TerminalAddress;
  node: string | undefined;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A terminal change, before it gets its `seq`, address and node. */
type Change = DistributiveOmit<Exclude<RuntimeEvent, { type: "snapshot" }>, keyof EventBaseFields>;

/** After the current call has answered and its caller has resumed. */
function later(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function matches(labels: Record<string, string>, wanted: Record<string, string>): boolean {
  return Object.entries(wanted).every(([key, value]) => labels[key] === value);
}

function cloneInfo(info: TerminalInfo): TerminalInfo {
  return structuredClone(info);
}
