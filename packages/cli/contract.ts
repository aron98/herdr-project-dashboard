/**
 * The version contract as the CLI tells it (§4.6): when the engine speaks a
 * contract this `board` doesn't, which side is older and how to update it.
 */
import {
  BOARD_CONTRACT,
  type ContractRange,
  type ContractSkew,
  contractSkew,
  describeContractRange,
  healthContract,
} from "@herdr-board/core";
import { ENGINE_VERSION } from "@herdr-board/engine";

/** Where releases are, for a `board` that is too old. */
export const RELEASES_URL = "https://github.com/aron98/herdr-project-dashboard/releases";

/** The engine as a contract mismatch or `/v1/health` names it. */
export interface EngineVersion extends ContractRange {
  version: string;
}

/**
 * What to tell the person when this `board` and the engine at `url` don't
 * share a contract: which is older, and how to update it.
 */
export function skewMessage(skew: ContractSkew, engine: EngineVersion, url: string): string {
  const mine = `board ${ENGINE_VERSION} (contract ${BOARD_CONTRACT})`;
  const theirs = `the engine at ${url} (version ${engine.version}, contract ${describeContractRange(engine)})`;
  if (skew === "client_old") {
    return (
      `${mine} is older than ${theirs} serves.\n` +
      `Update board to ${engine.version}: a release's board binary (${RELEASES_URL}/tag/v${engine.version}), ` +
      "or a build from a checkout of that version (bun run build:binaries)."
    );
  }
  return (
    `${theirs} is older than ${mine}.\n` +
    // `board engine update` comes with M13.3 (D132); until then the person
    // starts a newer board-engine themselves.
    "Update the engine: board engine update (from M13.3; until then, start a newer board-engine)."
  );
}

/** The skew between this `board` and an engine's `/v1/health`, if they don't share a contract. */
export function healthSkew(health: {
  contract?: number | undefined;
  min_contract?: number | undefined;
}): ContractSkew | undefined {
  return contractSkew(BOARD_CONTRACT, healthContract(health));
}
