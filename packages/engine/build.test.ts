import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  binaryName,
  build,
  buildArgs,
  ENTRIES,
  ENTRY,
  PROGRAMS,
  parseArgs,
  type SpawnOptions,
  TARGETS,
  versionFromTag,
} from "./build.ts";

describe("build targets", () => {
  test("Linux x64, Linux arm64 and macOS arm64 (plan M10)", () => {
    expect([...TARGETS]).toEqual(["linux-x64", "linux-arm64", "darwin-arm64"]);
    expect(TARGETS.map((t) => binaryName(t))).toEqual([
      "board-engine-linux-x64",
      "board-engine-linux-arm64",
      "board-engine-darwin-arm64",
    ]);
  });

  test("compiles bin.ts for the Bun target with the version defined", () => {
    const args = buildArgs("linux-arm64", "0.10.1", "/out/board-engine-linux-arm64");
    expect(args).toContain("--compile");
    expect(args).toContain("--target=bun-linux-arm64");
    expect(args).toContain('--define=BOARD_ENGINE_VERSION="0.10.1"');
    expect(args).toContain(ENTRY);
    expect(ENTRY.endsWith("/bin.ts")).toBe(true);
    expect(args).toContain("--outfile=/out/board-engine-linux-arm64");
  });

  test("compiles the board CLI from packages/cli/main.ts, with the same version (§4.3)", () => {
    expect([...PROGRAMS]).toEqual(["board-engine", "board"]);
    expect(binaryName("darwin-arm64", "board")).toBe("board-darwin-arm64");
    const args = buildArgs("linux-x64", "0.10.1", "/out/board-linux-x64", "board");
    expect(args).toContain(ENTRIES.board);
    expect(ENTRIES.board.endsWith("/packages/cli/main.ts")).toBe(true);
    expect(args).toContain('--define=BOARD_ENGINE_VERSION="0.10.1"');
    expect(args).not.toContain(ENTRY);
  });
});

describe("build", () => {
  async function progressOf(
    progress?: "stdout" | "stderr" | "capture",
  ): Promise<SpawnOptions["stdout"]> {
    const spawned: SpawnOptions[] = [];
    const outdir = await mkdtemp(join(tmpdir(), "board-engine-build-"));
    try {
      await build({
        version: "0.10.1",
        targets: ["linux-x64"],
        outdir,
        ...(progress ? { progress } : {}),
        spawn: (_argv, options) => {
          spawned.push(options);
          return { exited: Promise.resolve(0) };
        },
      });
    } finally {
      await rm(outdir, { recursive: true, force: true });
    }
    expect(spawned).toHaveLength(1);
    return spawned[0]?.stdout as SpawnOptions["stdout"];
  }

  test("compiles the engine alone unless asked for programs", async () => {
    const outdir = await mkdtemp(join(tmpdir(), "board-engine-build-"));
    const spawned: string[][] = [];
    const spawn = (argv: string[]) => {
      spawned.push(argv);
      return { exited: Promise.resolve(0) };
    };
    try {
      const engine = await build({ version: "1.0.0", targets: ["linux-x64"], outdir, spawn });
      expect(engine).toEqual([join(outdir, "board-engine-linux-x64")]);
      const both = await build({
        version: "1.0.0",
        targets: ["linux-x64", "darwin-arm64"],
        programs: ["board-engine", "board"],
        outdir,
        spawn,
      });
      expect(both.map((p) => p.slice(outdir.length + 1))).toEqual([
        "board-engine-linux-x64",
        "board-engine-darwin-arm64",
        "board-linux-x64",
        "board-darwin-arm64",
      ]);
      expect(spawned.at(-1)).toContain(ENTRIES.board);
    } finally {
      await rm(outdir, { recursive: true, force: true });
    }
  });

  test("bun build's progress goes to stdout, or to stderr for a caller answering in JSON", async () => {
    expect(await progressOf()).toBe("inherit");
    expect(await progressOf("stdout")).toBe("inherit");
    expect(await progressOf("stderr")).toBe(2);
    expect(await progressOf("capture")).toBe("pipe");
  });

  test("a captured build prints nothing, and shows its output only when it fails", async () => {
    const outdir = await mkdtemp(join(tmpdir(), "board-engine-build-"));
    const piped = (text: string) => new Response(text).body as ReadableStream<Uint8Array>;
    const spawned: SpawnOptions[] = [];
    const run = (code: number) =>
      build({
        version: "0.10.1",
        targets: ["linux-x64"],
        outdir,
        progress: "capture",
        spawn: (_argv, options) => {
          spawned.push(options);
          return {
            exited: Promise.resolve(code),
            stdout: piped("[12ms] bundle 1 modules\n"),
            stderr: piped(code === 0 ? "" : 'error: Could not resolve: "x"\n'),
          };
        },
      });
    try {
      expect(await run(0)).toEqual([join(outdir, "board-engine-linux-x64")]);
      expect(spawned[0]).toMatchObject({ stdout: "pipe", stderr: "pipe" });
      const failed = await run(1).catch((error: Error) => error.message);
      expect(failed).toBe(
        'bun build failed for board-engine linux-x64:\n[12ms] bundle 1 modules\nerror: Could not resolve: "x"',
      );
    } finally {
      await rm(outdir, { recursive: true, force: true });
    }
  });
});

describe("versionFromTag", () => {
  test("strips the v of a release tag", () => {
    expect(versionFromTag("v0.10.0")).toBe("0.10.0");
    expect(versionFromTag("v1.0.0-rc.1")).toBe("1.0.0-rc.1");
  });

  test("rejects anything else", () => {
    for (const tag of ["0.10.0", "v1", "vnext", "v1.2.3; rm -rf /"]) {
      expect(() => versionFromTag(tag)).toThrow("not a release tag");
    }
  });
});

describe("parseArgs", () => {
  test("builds every program for every target by default", () => {
    expect(parseArgs(["--tag", "v0.10.2"])).toMatchObject({
      version: "0.10.2",
      targets: [...TARGETS],
      programs: [...PROGRAMS],
    });
    expect(parseArgs(["--program", "board"]).programs).toEqual(["board"]);
    expect(() => parseArgs(["--program", "hc"])).toThrow("unknown program");
  });

  test("takes chosen targets and an output folder", () => {
    const options = parseArgs(["--target", "linux-x64", "--outdir", "/tmp/out"]);
    expect(options.targets).toEqual(["linux-x64"]);
    expect(options.outdir).toBe("/tmp/out");
  });

  test("rejects unknown targets and flags", () => {
    expect(() => parseArgs(["--target", "windows-x64"])).toThrow("unknown target");
    expect(() => parseArgs(["--fast", "yes"])).toThrow("unknown argument");
    expect(() => parseArgs(["--tag"])).toThrow("needs a value");
  });
});

describe("release workflow", () => {
  const file = join(import.meta.dir, "..", "..", ".github", "workflows", "release.yml");
  const text = readFileSync(file, "utf8");
  /** The workflow without its comments. */
  const runs = text.replace(/^\s*#.*$/gm, "");

  test("runs on v* tags only", () => {
    expect(runs).toContain('on:\n  push:\n    tags: ["v*"]\n\n');
  });

  test("builds the binaries from the tag and attaches all of them to the release", () => {
    expect(runs).toContain('bun run build:binaries --tag "$GITHUB_REF_NAME"');
    for (const target of TARGETS) {
      for (const program of PROGRAMS) {
        expect(runs).toContain(`dist/${binaryName(target, program)}`);
      }
    }
    expect(runs).toMatch(/gh release (create|upload) "\$GITHUB_REF_NAME"/);
  });

  test("never creates or moves a tag (tags are protected)", () => {
    expect(runs).toContain("--verify-tag");
    expect(runs).not.toMatch(/git (tag|push)/);
  });

  test("checks, lints and tests before releasing", () => {
    for (const command of ["bun run lint", "bun run typecheck", "bun test"]) {
      expect(runs).toContain(command);
    }
    expect(runs.indexOf("bun test")).toBeLessThan(runs.indexOf("build:binaries"));
  });

  test("only the release job may write to the repository", () => {
    expect(text).toMatch(/^permissions:\n {2}contents: read$/m);
    expect([...text.matchAll(/contents: write/g)]).toHaveLength(1);
    expect(text).toMatch(/^ {4}permissions:\n {6}contents: write$/m);
  });
});
