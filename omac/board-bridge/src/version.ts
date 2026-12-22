/**
 * The bridge's version and the API contract it speaks (spec §4.6). The skill
 * is built on its own (`install/install.sh`), so it keeps its own copies;
 * `skill.test.ts` checks them against `omac.yaml` and the core's contract.
 */

/** The skill's version, as `omac.yaml` names it. */
export const BRIDGE_VERSION = "0.12.0";

/** The contract of the source the bridge was built from: `BOARD_CONTRACT` in `packages/core`. */
export const BRIDGE_CONTRACT = 1;

/** The header the contract goes in (`CONTRACT_HEADER` in `packages/core`). */
export const CONTRACT_HEADER = "Board-Contract";

/** What `board-bridge --version` prints: `<version> contract <n>`. */
export function bridgeVersionLine(): string {
  return `${BRIDGE_VERSION} contract ${BRIDGE_CONTRACT}`;
}
