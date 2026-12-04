/**
 * Compiles `board-engine` into one binary per platform with
 * `bun build --compile` (plan M10). The release workflow runs it on `v*` tags
 * and attaches the binaries to the release; nothing it writes is committed.
 *
 *   bun packages/engine/build.ts [--tag v0.10.0 | --version 0.10.0] [--target linux-x64 …] [--outdir dist]
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import packageJson from "./package.json" with { type: "json" };

/** The platforms a release ships, as `<os>-<arch>` (Bun's targets without `bun-`). */
export const TARGETS = ["linux-x64", "linux-arm64", "darwin-arm64"] as const;
export type Target = (typeof TARGETS)[number];

export const ENTRY = join(import.meta.dir, "bin.ts");
const ROOT = resolve(import.meta.dir, "..", "..");

/** The binary's file name for a target, for example `board-engine-linux-x64`. */
export function binaryName(target: Target): string {
  return `board-engine-${target}`;
}

/** A tag such as `v0.10.0` as the version the binary reports (`0.10.0`). */
export function versionFromTag(tag: string): string {
  if (!/^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(tag)) {
    throw new Error(`not a release tag: ${tag} (expected v<major>.<minor>.<patch>)`);
  }
  return tag.slice(1);
}

/** The `bun build` arguments that compile one target. */
export function buildArgs(target: Target, version: string, outfile: string): string[] {
  return [
    "build",
    "--compile",
    `--target=bun-${target}`,
    `--define=BOARD_ENGINE_VERSION=${JSON.stringify(version)}`,
    ENTRY,
    `--outfile=${outfile}`,
  ];
}

export interface BuildOptions {
  version: string;
  targets: readonly Target[];
  outdir: string;
  /**
   * Where `bun build`'s progress goes: this process's stdout (the default)
   * or its stderr, for a caller whose stdout is an answer (`--json`).
   */
  progress?: "stdout" | "stderr";
  /** Starts `bun build`; `Bun.spawn` by default (tests replace it). */
  spawn?: (argv: string[], options: SpawnOptions) => { exited: Promise<number> };
}

/** The options {@link build} starts `bun build` with. */
export interface SpawnOptions {
  cwd: string;
  /** `"inherit"`, or 2 (this process's stderr). */
  stdout: "inherit" | 2;
  stderr: "inherit";
}

export function parseArgs(argv: readonly string[]): BuildOptions {
  let version = packageJson.version;
  const targets: Target[] = [];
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
    } else throw new Error(`unknown argument ${flag}`);
  }
  return { version, targets: targets.length > 0 ? targets : [...TARGETS], outdir };
}

/** Compiles each target into the output folder; returns the binaries' paths. */
export async function build(options: BuildOptions): Promise<string[]> {
  await mkdir(options.outdir, { recursive: true });
  const built: string[] = [];
  const spawn = options.spawn ?? ((argv, spawnOptions) => Bun.spawn(argv, spawnOptions));
  for (const target of options.targets) {
    const outfile = join(options.outdir, binaryName(target));
    const proc = spawn([process.execPath, ...buildArgs(target, options.version, outfile)], {
      cwd: ROOT,
      stdout: options.progress === "stderr" ? 2 : "inherit",
      stderr: "inherit",
    });
    if ((await proc.exited) !== 0) throw new Error(`bun build failed for ${target}`);
    built.push(outfile);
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
