/** `board doctor` (§4.3, §7.9, §13.4) against the engine's API, with the fake runtime. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type EngineServer,
  NodesService,
  READINESS_CHECK,
  Store,
  startServer,
  Topology,
} from "@herdr-board/engine";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { main } from "./main.ts";

const TOKEN = "test-token-0123456789";
const topology = Topology.fromConfig({
  nodes: {
    self: { roles: ["control", "worker"] },
    "gpu-box": { roles: ["worker"] },
    "build-vm": { roles: ["worker"] },
  },
});

let dir: string;
let store: Store;
let server: EngineServer;

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "config"));
  await writeFile(join(dir, "client-token"), `${TOKEN}\n`, { mode: 0o600 });
  store = await Store.open({ dataDir: join(dir, "data"), watch: false });
  const runtime = new FakeRuntime({ topology })
    .machine("build-vm", "unreachable", "no route to host")
    .onExec((node, argv) => {
      if (argv[3] !== READINESS_CHECK) return {};
      if (node === "gpu-box") {
        return { stdout: "board_version=0.0.0\nomac_herdr_version=0.4.1\nboard_bridge=no\n" };
      }
      return { stdout: "board_version=0.0.0\n" };
    });
  const nodes = new NodesService(topology, runtime, { omac: (spec) => spec.name === "gpu-box" });
  server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0", nodes, runtime });
  await writeFile(
    join(dir, "config", "client.toml"),
    `url = "${server.url.origin}"\ntoken_file = "~/client-token"\n`,
  );
});

afterEach(async () => {
  await server.stop();
  await store.close();
  await removeDir(dir);
});

async function board(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    env: {},
    home: dir,
    configDir: join(dir, "config"),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("checks every node now and lists what each lacks, the omac checks included", async () => {
  const result = await board(["doctor"]);
  expect(result.code).toBe(1);
  expect(result.out).toContain("self (control, worker): ready");
  expect(result.out).toContain("gpu-box (worker): ready");
  expect(result.out).toContain(
    "! omac runs can't start: omac-herdr on gpu-box is version 0.4.1; omac runs need 0.5.0 or newer",
  );
  expect(result.out).toContain(
    "! omac runs can't start: the board-bridge omac skill isn't installed on gpu-box",
  );
  expect(result.out).toContain("build-vm (worker): unreachable: machine build-vm is unreachable");
  expect(result.out).toContain("1 node(s) with problems");
});

test("--json prints the engine's answer", async () => {
  const result = await board(["--json", "doctor"]);
  const answer = JSON.parse(result.out) as { nodes: { node: string; warnings: string[] }[] };
  expect(answer.nodes.map((n) => n.node)).toEqual(["self", "gpu-box", "build-vm"]);
  expect(answer.nodes[1]?.warnings).toHaveLength(2);
});

test("--help prints the usage", async () => {
  const result = await board(["doctor", "--help"]);
  expect(result).toMatchObject({ code: 0 });
  expect(result.out).toContain("Usage: board doctor");
});
