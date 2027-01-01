/** What a `board` command runs with: where it is, how it prints, and its fakes in tests. */
import type { MinisignPublicKey, NodeRuntime, Topology } from "@herdr-board/engine";
import type { BuildOptions } from "@herdr-board/engine/build";
import type { HerdrApp } from "./mods/install.ts";
import type { Progress } from "./progress.ts";

export interface CliContext {
  /** The home folder, for `~` in paths. */
  home: string;
  /** `~/.config/herdr-board`: `config.toml`, `client.toml`, `token`. */
  configDir: string;
  /** The folder the command was run from, for relative paths such as `--bin`. */
  cwd: string;
  /** The environment (`BOARD_URL`, `BOARD_TOKEN`). */
  env: Readonly<Record<string, string | undefined>>;
  /** Prints to standard output; one call per line or block, without the final newline. */
  out(text: string): void;
  /** Prints to standard error. */
  err(text: string): void;
  /**
   * Shows long steps as they run (progress.ts); by default plain lines on
   * standard error, with a spinner when standard error is a terminal.
   */
  progress?: Progress;
  /** Whether `--json` was given: print the API's answers as JSON. */
  json: boolean;
  /** Reads all of standard input (`--body-file -`); `Bun.stdin` by default. Tests pass a fake. */
  stdin?: () => Promise<string>;
  /** The node runtime (§4.4); herdr-core through `hc` by default. Tests pass a fake. */
  runtime?: (topology: Topology) => NodeRuntime;
  /** `fetch`; tests may replace it. */
  fetch?: typeof fetch;
  /** How long, and how often, a request is tried while the engine updates, in ms (default 10 min, 2 s). */
  updatingRetryMs?: number;
  updatingPollMs?: number;
  /** How long `board engine start` waits for the engine to answer, in ms (default 20 s). */
  startTimeoutMs?: number;
  /** How often it asks, in ms (default 250). */
  startPollMs?: number;
  /**
   * Asks the person a yes/no question (`board mods`); default: on the terminal,
   * and `undefined` (not asked, taken as no) without one.
   */
  ask?: (question: string) => Promise<boolean | undefined>;
  /**
   * Asks the person for a line of text (`board setup`, `board nodes add`);
   * default: on the terminal, and `undefined` (not asked) without one.
   */
  prompt?: (question: string) => Promise<string | undefined>;
  /** Runs `herdr-app` (`board mods`); tests pass a fake. */
  herdrApp?: HerdrApp;
  /** `process.platform`; tests may pretend another. */
  platform?: string;
  /** `process.arch`; tests may pretend another. */
  arch?: string;
  /** `process.execPath`, this board's own binary when it is compiled; tests may pretend another. */
  execPath?: string;
  /** The release keys `board mods install` verifies a release's mods with; the pinned ones by default (tests pass test keys). */
  releaseKeys?: readonly MinisignPublicKey[];
  /** How long `board mods install` waits for `layout.clone`, in ms (default 5 s). */
  cloneWaitMs?: number;
  /** Runs a program on this machine (`ssh`, `scp`); tests pass a fake. */
  exec?: Exec;
  /**
   * Starts `bun build` when `board engine install` compiles the engine for a
   * node (without `--bin`); `Bun.spawn` by default. Tests pass a fake.
   */
  spawnBuild?: BuildOptions["spawn"];
  /**
   * Whether this `board` is a compiled binary (a release, or
   * `bun run build:binaries`) rather than run by Bun from a checkout; it
   * then can't compile anything. Found out by default; tests may pretend.
   */
  compiled?: boolean;
  /**
   * Adds a machine to this machine's herdr-core (`hc machine add`, through
   * the adapter); resolves with the exit code. Tests pass a fake.
   */
  addMachine?: (target: string, name: string) => Promise<number>;
  /** The terminal `board attach` runs in; this process's by default. */
  terminal?: AttachTerminal;
  /** What the person types into `board chat <project>`; this terminal by default. Tests pass a fake. */
  chatInput?: () => ChatInput;
  /** Opens a WebSocket (`board attach`); tests may replace it. */
  webSocket?: (url: string) => WebSocket;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs `argv`. `interactive` gives it this terminal (it may ask the person
 * something), so its output isn't captured; `input` is its standard input.
 */
export type Exec = (argv: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

export interface ExecOptions {
  interactive?: boolean;
  timeoutMs?: number;
  input?: string;
  /** The step this run is, for progress ("Logging in to homelab"); else one read from `argv`. */
  step?: string;
  /** How long it usually takes, in ms; after that the progress says it is still waiting. */
  usualMs?: number;
  /** What it waits for, for that line ("homelab to answer over SSH"). */
  waitingFor?: string;
  /**
   * A non-zero exit is an answer, not a failure ("no such file" for a
   * probe): the step isn't marked failed for it, unless the exit is above
   * 128: killed by a signal (at its timeout), or `ssh` or `scp` itself
   * failed (255).
   */
  mayFail?: boolean;
}

/** Where `board chat` reads the person's lines, next to what it prints. */
export interface ChatInput {
  /** Each line typed, until the person leaves (`ctrl+d`). */
  lines(): AsyncIterable<string>;
  /** Prints with `write`, keeping the line being typed. */
  show(write: () => void): void;
  close(): void;
}

/** The terminal `board attach` shows an agent's terminal in. */
export interface AttachTerminal {
  /** Its size in cells. */
  size(): { cols: number; rows: number };
  /** Starts passing every key as it is (raw mode); returns how to stop. */
  start(onInput: (data: Uint8Array) => void, onResize: () => void): () => void;
  write(data: Uint8Array): void;
}
