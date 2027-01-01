/** The skill's files follow omac's contract and agree with the sidecar's routes. */
import { expect, test } from "bun:test";
import { access, constants, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BOARD_CONTRACT,
  CONTRACT_HEADER as CORE_CONTRACT_HEADER,
} from "../../packages/core/index.ts";
import { matchRoute, ROUTES } from "./src/routes.ts";
import {
  BRIDGE_CONTRACT,
  BRIDGE_VERSION,
  bridgeVersionLine,
  CONTRACT_HEADER,
} from "./src/version.ts";

const DIR = import.meta.dir;

interface Manifest {
  name: string;
  version: string;
  sidecar: {
    command: string[];
    mount: string;
    env_passthrough: string[];
    health: { path: string };
    approvals: { endpoints: { match: string; approval: string }[] };
    install_scripts: Record<string, string>;
  };
}

const manifest = Bun.YAML.parse(await readFile(join(DIR, "omac.yaml"), "utf8")) as Manifest;

test("the names agree: folder, omac.yaml, SKILL.md and the mount", async () => {
  const skill = await readFile(join(DIR, "SKILL.md"), "utf8");
  const front = Bun.YAML.parse(skill.split("---")[1] as string) as {
    name: string;
    description: string;
  };
  expect(manifest.name).toBe("board-bridge");
  expect(front.name).toBe("board-bridge");
  expect(manifest.sidecar.mount).toBe("board-bridge");
  expect(front.description.length).toBeLessThanOrEqual(1024);
  expect(skill.split("\n").length).toBeLessThan(500);
});

test("the sidecar gets the run's URL, id and one-time code, never a token", () => {
  expect(manifest.sidecar.command).toEqual(["bin/board-bridge", "sidecar"]);
  expect(manifest.sidecar.env_passthrough).toEqual(["BOARD_URL", "BOARD_RUN", "BOARD_BRIDGE_CODE"]);
  expect(JSON.stringify(manifest)).not.toContain("BOARD_TOKEN");
});

test("exactly the forwarded operations and /status run without a prompt", () => {
  const endpoints = manifest.sidecar.approvals.endpoints;
  expect(endpoints.every((e) => e.approval === "none")).toBe(true);
  expect(endpoints.map((e) => e.match)).toContain(`GET ${manifest.sidecar.health.path}`);
  const examples: Record<string, string> = {
    "{key}": "DASH-1",
    "{slug}": "dash",
    "{chat}": "c_0123456789ab",
    "{schedule}": "weekly",
    "{draft}": "2026-12-01-chat-split",
  };
  const operations = endpoints
    .filter((e) => e.match !== "GET /status")
    .map((e) => {
      const [method, pattern] = e.match.split(" ") as [string, string];
      const path = pattern.replace(/\{[a-z]+\}/g, (p) => examples[p] as string);
      const query = new URLSearchParams({ project: "dash" });
      return matchRoute(method, path, query)?.operation ?? "none";
    });
  expect<string[]>(operations.sort()).toEqual(ROUTES.map((r) => r.operation).sort());
});

test("the install script and the board shim are executable", async () => {
  for (const script of [
    ...new Set(Object.values(manifest.sidecar.install_scripts)),
    "scripts/board",
  ]) {
    await access(join(DIR, script), constants.X_OK);
  }
});

test("the bridge's version is omac.yaml's, and its contract the core's (§4.6)", () => {
  expect(BRIDGE_VERSION).toBe(manifest.version);
  expect(BRIDGE_CONTRACT).toBe(BOARD_CONTRACT);
  expect(CONTRACT_HEADER).toBe(CORE_CONTRACT_HEADER);
  expect(bridgeVersionLine()).toBe(`${manifest.version} contract ${BOARD_CONTRACT}`);
});
