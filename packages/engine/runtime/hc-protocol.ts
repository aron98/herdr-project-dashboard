/**
 * Reading herdr-core's JSON-RPC answers (`hc schema`, protocol generation 1)
 * into the runtime's types. Lenient: fields the engine doesn't need may be
 * missing, and unknown fields are ignored, so a newer herdr-core still works.
 * Shapes as recorded with herdr-core 0.1.22 (spikes S3, S6).
 */
import type { Topology } from "../nodes/topology.ts";
import {
  type CoreEpoch,
  type ExecResult,
  type MachineState,
  type ReadResult,
  RuntimeError,
  type RuntimeEvent,
  type SendResult,
  type TerminalAddress,
  type TerminalForeground,
  type TerminalInfo,
  type TerminalStatus,
} from "./types.ts";

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown, what: string): Json {
  if (!isObject(value)) throw protocolError(`${what} is not an object`);
  return value;
}

function protocolError(message: string): RuntimeError {
  return new RuntimeError("protocol", `unexpected answer from herdr-core: ${message}`);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function requiredString(json: Json, key: string, what: string): string {
  const value = str(json[key]);
  if (value === undefined) throw protocolError(`${what} has no ${key}`);
  return value;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function labels(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) if (typeof v === "string") out[k] = v;
  return out;
}

export function parseStatus(value: unknown): TerminalStatus | null {
  if (!isObject(value)) return null;
  const state = str(value.state);
  if (state === undefined) return null;
  const status: TerminalStatus = { state };
  const app = str(value.app);
  if (app !== undefined) status.app = app;
  const kind = str(value.kind);
  if (kind !== undefined) status.kind = kind;
  const msg = str(value.msg);
  if (msg !== undefined) status.msg = msg;
  const progress = num(value.progress);
  if (progress !== undefined) status.progress = progress;
  return status;
}

export function parseForeground(value: unknown): TerminalForeground | null {
  if (!isObject(value)) return null;
  return {
    pid: num(value.pid) ?? 0,
    name: str(value.name) ?? "",
    argv: strings(value.argv),
    cwd: str(value.cwd) ?? "",
  };
}

/**
 * The machine part of an address (`gpu-box/inner` in `gpu-box/inner/t7`), or
 * `undefined` for a terminal on the control node.
 */
export function machinePath(address: TerminalAddress): string | undefined {
  const slash = address.lastIndexOf("/");
  return slash === -1 ? undefined : address.slice(0, slash);
}

/**
 * A terminal record's address, qualified with the machine it was asked for or
 * reported on: herdr-core's records give a terminal's address on its own core
 * (`t7`), which lacks the `gpu-box/` prefix for a remote terminal. An address
 * that already has a machine is kept.
 */
export function qualifyAddress(address: string, machine: string | undefined): TerminalAddress {
  return machine !== undefined && !address.includes("/") ? `${machine}/${address}` : address;
}

/**
 * A terminal record. `machine` is where it was asked for (`hc run --on
 * gpu-box`, or the machine part of the address that was asked about); the
 * record's address is qualified with it ({@link qualifyAddress}).
 */
export function parseTerminal(value: unknown, topology: Topology, machine?: string): TerminalInfo {
  const json = object(value, "a terminal");
  const address = qualifyAddress(requiredString(json, "address", "a terminal"), machine);
  const where = topology.locate(address);
  return {
    address,
    node: where.node,
    machine: where.machine,
    name: str(json.name) ?? null,
    labels: labels(json.labels),
    argv: strings(json.argv),
    cwd: str(json.cwd) ?? "",
    state: json.state === "finished" ? "finished" : "live",
    status: parseStatus(json.status),
    turn: num(json.turn) ?? 0,
    parent: str(json.parent) ?? null,
    pid: num(json.pid) ?? null,
    exitCode: num(json.exit_code) ?? null,
    signal: num(json.signal) ?? null,
    reason: str(json.reason) ?? null,
    createdMs: num(json.created_ms) ?? 0,
    finishedMs: num(json.finished_ms) ?? null,
  };
}

/** `terminal.list`'s and `events.subscribe`'s `terminals`. */
export function parseTerminals(value: unknown, topology: Topology): TerminalInfo[] {
  const json = object(value, "a terminal list");
  if (!Array.isArray(json.terminals)) throw protocolError("a terminal list has no terminals");
  return json.terminals.map((t) => parseTerminal(t, topology));
}

export function parseMachines(value: unknown): MachineState[] {
  const json = object(value, "a machine list");
  if (!Array.isArray(json.machines)) throw protocolError("a machine list has no machines");
  return json.machines.map((m): MachineState => {
    const machine = object(m, "a machine");
    return {
      name: requiredString(machine, "name", "a machine"),
      state: str(machine.state) ?? "unreachable",
      why: str(machine.why) ?? null,
      target: str(machine.target) ?? "",
      via: machine.via === true,
      host: str(machine.host) ?? "",
      version: str(machine.version) ?? "",
    };
  });
}

/** `machine.exec`: stdout and stderr arrive base64-encoded. */
export function parseExecResult(value: unknown): ExecResult {
  const json = object(value, "an exec result");
  return {
    code: num(json.code) ?? null,
    signal: num(json.signal) ?? null,
    stdout: decodeBase64(str(json.stdout) ?? ""),
    stderr: decodeBase64(str(json.stderr) ?? ""),
    timedOut: json.timed_out === true,
    truncated: json.truncated === true,
    ms: num(json.ms) ?? 0,
  };
}

function decodeBase64(text: string): string {
  return Buffer.from(text, "base64").toString("utf8");
}

export function parseSendResult(value: unknown): SendResult {
  const json = object(value, "a send result");
  return {
    turn: num(json.turn) ?? 0,
    status: str(json.status) ?? null,
    started: typeof json.started === "boolean" ? json.started : null,
  };
}

export function parseReadResult(value: unknown): ReadResult {
  const json = object(value, "a read result");
  return { text: str(json.text) ?? "", complete: json.complete !== false };
}

/**
 * The herdr-core process from `server.status`: its permanent id, its pid,
 * and when it started (`nowMs` minus its uptime).
 */
export function parseEpoch(value: unknown, nowMs: number): CoreEpoch {
  const json = object(value, "a server status");
  const core = object(json.core, "a server status's core");
  const pid = num(json.pid);
  const uptime = num(json.uptime_ms);
  if (pid === undefined || uptime === undefined) {
    throw protocolError("a server status lacks pid or uptime_ms");
  }
  return { id: requiredString(core, "id", "a core"), pid, startedMs: nowMs - uptime };
}

/** How far apart two readings of one process's start may be (uptime is read at different times). */
const START_TOLERANCE_MS = 5_000;

/** Whether two epochs are the same herdr-core process. */
export function sameEpoch(a: CoreEpoch, b: CoreEpoch): boolean {
  return (
    a.id === b.id && a.pid === b.pid && Math.abs(a.startedMs - b.startedMs) <= START_TOLERANCE_MS
  );
}

/** The `seq` of `events.subscribe`'s answer. */
export function parseSnapshotSeq(value: unknown): number {
  const seq = num(object(value, "a subscription").seq);
  if (seq === undefined) throw protocolError("a subscription has no seq");
  return seq;
}

/**
 * One notification on an event subscription, or `undefined` for those that
 * carry no change (`heartbeat`). `missed` comes with a fresh snapshot.
 */
export function parseNotification(
  message: Json,
  topology: Topology,
): RuntimeEvent | { type: "heartbeat"; seq: number } | undefined {
  const params = isObject(message.params) ? message.params : {};
  switch (message.method) {
    case "event":
      return parseEvent(params, topology);
    case "heartbeat":
      return { type: "heartbeat", seq: num(params.seq) ?? 0 };
    case "missed":
      return {
        type: "snapshot",
        seq: num(params.seq) ?? 0,
        terminals: Array.isArray(params.terminals) ? parseTerminals(params, topology) : [],
        restarted: false,
      };
    default:
      return undefined;
  }
}

/** One `event` notification's `params`: `{ seq, terminal, type, data }`. */
export function parseEvent(params: Json, topology: Topology): RuntimeEvent {
  const seq = num(params.seq);
  const terminal = str(params.terminal);
  const type = str(params.type);
  if (seq === undefined || terminal === undefined || type === undefined) {
    throw protocolError("an event lacks seq, terminal or type");
  }
  const data = isObject(params.data) ? params.data : {};
  const base = { seq, terminal, node: topology.locate(terminal).node };
  switch (type) {
    case "created":
      return {
        ...base,
        type,
        info: parseTerminal({ address: terminal, ...data }, topology, machinePath(terminal)),
      };
    case "status":
      return { ...base, type, status: parseStatus(data.status) };
    case "turn":
      return { ...base, type, turn: num(data.turn) ?? 0, state: str(data.state) ?? "" };
    case "labels":
      return { ...base, type, labels: labels(data.labels) };
    case "foreground":
      return { ...base, type, foreground: parseForeground(data) };
    case "finished":
      return {
        ...base,
        type,
        exitCode: num(data.exit_code) ?? null,
        signal: num(data.signal) ?? null,
        reason: str(data.reason) ?? null,
        finishedMs: num(data.finished_ms) ?? null,
      };
    default:
      return { ...base, type: "other", kind: type, data: params.data };
  }
}

/**
 * A JSON-RPC error as a {@link RuntimeError}:
 * `{ code, message, data: { kind, hint } }`.
 */
export function parseRpcError(value: unknown): RuntimeError {
  if (!isObject(value)) return protocolError("an error without details");
  const data = isObject(value.data) ? value.data : {};
  return new RuntimeError(
    str(data.kind) ?? "internal",
    str(value.message) ?? "herdr-core reported an error",
    str(data.hint),
  );
}
