#!/usr/bin/env bun
/**
 * `board-bridge`, compiled into one binary (`install/install.sh`):
 *
 *   board-bridge sidecar     the sidecar omac starts outside the sandbox (omac.yaml)
 *   board-bridge --version   `<version> contract <n>` (spec §4.6)
 *   board-bridge <board …>   the in-sandbox board commands (scripts/board)
 */
import { runClient } from "./client.ts";
import { BridgeError, startSidecar } from "./sidecar.ts";
import { bridgeVersionLine } from "./version.ts";

async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === "--version" && argv.length === 1) {
    console.log(bridgeVersionLine());
    return 0;
  }
  if (argv[0] === "sidecar") {
    try {
      await startSidecar(process.env);
    } catch (error) {
      if (!(error instanceof BridgeError)) throw error;
      console.error(`board-bridge: ${error.message}`);
      return 1;
    }
    return -1; // keep serving
  }
  return runClient(argv, {
    env: process.env,
    out: (text) => console.log(text),
    err: (text) => console.error(text),
  });
}

const code = await main(process.argv.slice(2));
if (code >= 0) process.exit(code);
