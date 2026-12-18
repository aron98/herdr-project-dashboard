/**
 * Compiles `board-engine` and the `board` CLI into one binary per platform
 * with `bun build --compile` (plan M10): the engine for control nodes, the
 * CLI for workers (`board nodes setup`, §4.3). The release workflow runs it
 * on `v*` tags and attaches the binaries to the release; nothing it writes
 * is committed.
 *
 *   bun packages/engine/build.ts [--tag v0.10.0 | --version 0.10.0] [--target linux-x64 …] [--program board …] [--outdir dist]
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import packageJson from "./package.json" with { type: "json" };

/** The platforms a release ships, as `<os>-<arch>` (Bun's targets without `bun-`). */
export const TARGETS = ["linux-x64", "linux-arm64", "darwin-arm64"] as const;
export type Target = (typeof TARGETS)[number];

/** The programs a release ships: the engine, and the CLI agents on workers need. */
export const PROGRAMS = ["board-engine", "board"] as const;
export type Program = (typeof PROGRAMS)[number];

export const ENTRY = join(import.meta.dir, "bin.ts");
const ROOT = resolve(import.meta.dir, "..", "..");
/** Each program's entry point. */
export const ENTRIES: Readonly<Record<Program, string>> = {
  "board-engine": ENTRY,
  board: join(ROOT, "packages", "cli", "main.ts"),
};

/** The binary's file name for a target, for example `board-engine-linux-x64` or `board-linux-x64`. */
export function binaryName(target: Target, program: Program = "board-engine"): string {
  return `${program}-${target}`;
}

/** A tag such as `v0.10.0` as the version the binary reports (`0.10.0`). */
export function versionFromTag(tag: string): string {
  if (!/^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(tag)) {
    throw new Error(`not a release tag: ${tag} (expected v<major>.<minor>.<patch>)`);
  }
  return tag.slice(1);
}

/**
 * The `bun build` arguments that compile one program for one target. Both
 * report the version (`--version`): the CLI shares the engine's.
 */
export function buildArgs(
  target: Target,
  version: string,
  outfile: string,
  program: Program = "board-engine",
): string[] {
  return [
    "build",
    "--compile",
    `--target=bun-${target}`,
    `--define=BOARD_ENGINE_VERSION=${JSON.stringify(version)}`,
    ENTRIES[program],
    `--outfile=${outfile}`,
  ];
}

export interface BuildOptions {
  version: string;
  targets: readonly Target[];
  /** The programs to compile; the engine alone by default. */
  programs?: readonly Program[];
  outdir: string;
  /**
   * Where `bun build`'s progress goes: this process's stdout (the default),
   * its stderr, for a caller whose stdout is an answer (`--json`), or
   * nowhere (`capture`), for a caller drawing its own progress on the
   * terminal: the output is then kept, and only shown in the error when the
   * build fails.
   */
  progress?: "stdout" | "stderr" | "capture";
  /** Starts `bun build`; `Bun.spawn` by default (tests replace it). */
  spawn?: (argv: string[], options: SpawnOptions) => SpawnedBuild;
}

/** A started `bun build`: its exit code, and its output when it was piped. */
export interface SpawnedBuild {
  exited: Promise<number>;
  stdout?: ReadableStream<Uint8Array> | number | null | undefined;
  stderr?: ReadableStream<Uint8Array> | number | null | undefined;
}

/** The options {@link build} starts `bun build` with. */
export interface SpawnOptions {
  cwd: string;
  /** `"inherit"`, 2 (this process's stderr), or `"pipe"` (captured). */
  stdout: "inherit" | 2 | "pipe";
  /** `"inherit"`, or `"pipe"` (captured). */
  stderr: "inherit" | "pipe";
}

/** All a piped output says; nothing for one that wasn't piped. */
async function textOf(stream: SpawnedBuild["stdout"]): Promise<string> {
  return stream instanceof ReadableStream ? new Response(stream).text() : "";
}

export function parseArgs(argv: readonly string[]): BuildOptions {
  let version = packageJson.version;
  const targets: Target[] = [];
  const programs: Program[] = [];
  let outdir = join(ROOT, "dist");
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    i++;
    if (flag === "--version") version = value;
    else if (flag === "--tag") version = versionFromTag(value);
    else if (flag === "--outdir") outdir = resolve(value);
    else if (flag === "--target") {
      if (!(TARGETS as readonly string[]).includes(value)) {
        throw new Error(`unknown target ${value} (one of ${TARGETS.join(", ")})`);
      }
      targets.push(value as Target);
    } else if (flag === "--program") {
      if (!(PROGRAMS as readonly string[]).includes(value)) {
        throw new Error(`unknown program ${value} (one of ${PROGRAMS.join(", ")})`);
      }
      programs.push(value as Program);
    } else throw new Error(`unknown argument ${flag}`);
  }
  return {
    version,
    targets: targets.length > 0 ? targets : [...TARGETS],
    programs: programs.length > 0 ? programs : [...PROGRAMS],
    outdir,
  };
}

/** Compiles each program for each target into the output folder; returns the binaries' paths. */
export async function build(options: BuildOptions): Promise<string[]> {
  await mkdir(options.outdir, { recursive: true });
  const built: string[] = [];
  const spawn = options.spawn ?? ((argv, spawnOptions) => Bun.spawn(argv, spawnOptions));
  for (const program of options.programs ?? ["board-engine"]) {
    for (const target of options.targets) {
      const outfile = join(options.outdir, binaryName(target, program));
      const args = buildArgs(target, options.version, outfile, program);
      const capture = options.progress === "capture";
      const proc = spawn([process.execPath, ...args], {
        cwd: ROOT,
        stdout: capture ? "pipe" : options.progress === "stderr" ? 2 : "inherit",
        stderr: capture ? "pipe" : "inherit",
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        textOf(proc.stdout),
        textOf(proc.stderr),
      ]);
      if (code !== 0) {
        const output = `${stdout}${stderr}`.trim();
        const shown = output ? `:\n${output}` : "";
        throw new Error(`bun build failed for ${program} ${target}${shown}`);
      }
      built.push(outfile);
    }
  }
  return built;
}

if (import.meta.main) {
  try {
    const built = await build(parseArgs(process.argv.slice(2)));
    for (const path of built) console.log(path);
  } catch (error) {
    console.error(`build: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
