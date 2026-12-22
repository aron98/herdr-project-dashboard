/**
 * The version contract (§4.6): the API's contract number, which every client
 * sends and the engine checks, and what a client says when the engine speaks
 * another one. Shared by the engine, the CLI, the web board, the
 * `board-bridge` sidecar and (as constants in `contract.js`) the mods.
 *
 * No zod here: the web board imports this module (as
 * `@herdr-board/core/version`), and zod probes `new Function` when it parses,
 * which the web board's Content-Security-Policy refuses. The schema of a
 * refusal's details is in `contract-mismatch.ts`.
 */
/**
 * The contract this source speaks: raised with every change of the API that
 * breaks a client. Changes that only add (a field, an endpoint) keep it.
 *
 * 2: inbox items may have no project (the engine's update items, the pool's
 * `accounts_exhausted`; §11).
 */
export const BOARD_CONTRACT = 2;

/** The first contract whose clients take inbox items without a project. */
export const PROJECTLESS_ITEMS_CONTRACT = 2;

/** The oldest contract an engine built from this source still serves. */
export const BOARD_MIN_CONTRACT = 1;

/** The request header a client names its contract in (§13.1). */
export const CONTRACT_HEADER = "Board-Contract";

/** A client that sends no contract speaks this one (every client built before §4.6). */
export const DEFAULT_CLIENT_CONTRACT = 1;

/** The code a WebSocket is closed with when its client's contract is out of range. */
export const WS_CLOSE_CONTRACT = 4426;

/** The error code of a refusal for the contract (§4.6). */
export const CONTRACT_MISMATCH = "contract_mismatch";

/** The contracts an engine serves: `min_contract`…`contract`. */
export interface ContractRange {
  contract: number;
  min_contract: number;
}

/**
 * Which side is older, when a client's contract is outside an engine's
 * range: `client_old` below `min_contract`, `engine_old` above `contract`;
 * `undefined` when it is within.
 */
export type ContractSkew = "client_old" | "engine_old";

export function contractSkew(client: number, range: ContractRange): ContractSkew | undefined {
  if (client < range.min_contract) return "client_old";
  if (client > range.contract) return "engine_old";
  return undefined;
}

/**
 * The contract range an engine's `/v1/health` reports. An engine from before
 * §4.6 reports none: it speaks contract 1 only.
 */
export function healthContract(health: {
  contract?: number | undefined;
  min_contract?: number | undefined;
}): ContractRange {
  const contract = health.contract ?? DEFAULT_CLIENT_CONTRACT;
  return { contract, min_contract: health.min_contract ?? contract };
}

/**
 * A `Board-Contract` header's contract: {@link DEFAULT_CLIENT_CONTRACT} when
 * there is none, `undefined` when it isn't a whole number of 1 or more.
 */
export function parseContractHeader(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return DEFAULT_CLIENT_CONTRACT;
  const text = value.trim();
  if (!/^[1-9][0-9]{0,8}$/.test(text)) return undefined;
  return Number(text);
}

/** How a contract range reads: `2` or `1–3`. */
export function describeContractRange(range: ContractRange): string {
  return range.min_contract === range.contract
    ? `${range.contract}`
    : `${range.min_contract}–${range.contract}`;
}

/** What a `board` (or `board-bridge`) `--version` prints: `<version> contract <n>`. */
export function versionLine(version: string, contract: number = BOARD_CONTRACT): string {
  return `${version} contract ${contract}`;
}

/**
 * What the engine's `--version` prints: `<version> contract <min>-<contract>`,
 * then `data-format <n>` when given (§4.6, Trust step 4).
 */
export function engineVersionLine(
  version: string,
  range: ContractRange,
  dataFormat?: number,
): string {
  const line = `${version} contract ${range.min_contract}-${range.contract}`;
  return dataFormat === undefined ? line : `${line} data-format ${dataFormat}`;
}

/**
 * Reads a `--version` line: `<version> contract <n>` (a client) or
 * `<version> contract <min>-<contract>` (the engine), possibly followed by
 * more (`data-format <n>`). A line without `contract` is a build from before
 * §4.6: contract 1.
 */
export function parseVersionLine(
  line: string,
): { version: string; contract: number; min_contract: number } | undefined {
  const words = line.trim().split(/\s+/);
  const version = words[0];
  if (version === undefined || version === "") return undefined;
  const at = words.indexOf("contract");
  if (at === -1) {
    return {
      version,
      contract: DEFAULT_CLIENT_CONTRACT,
      min_contract: DEFAULT_CLIENT_CONTRACT,
    };
  }
  const match = /^([1-9][0-9]*)(?:-([1-9][0-9]*))?$/.exec(words[at + 1] ?? "");
  if (!match) return undefined;
  const first = Number(match[1]);
  const second = match[2] === undefined ? first : Number(match[2]);
  if (second < first) return undefined;
  return { version, contract: second, min_contract: first };
}

/**
 * Reads what an engine's `--version` must print for an update to it (§4.6,
 * Trust step 4): `<version> contract <min>-<contract> data-format <n>`,
 * every part of it. Unlike {@link parseVersionLine} it assumes nothing for a
 * part that is missing. Words after these are a later engine's additions.
 */
export function parseEngineVersionLine(
  line: string,
): { version: string; contract: number; min_contract: number; data_format: number } | undefined {
  const match = /^(\S+) contract ([1-9]\d*)-([1-9]\d*) data-format ([1-9]\d*)(?:\s.*)?$/.exec(
    line.trim(),
  );
  if (!match) return undefined;
  const range = { min_contract: Number(match[2]), contract: Number(match[3]) };
  if (range.contract < range.min_contract) return undefined;
  return { version: match[1] as string, ...range, data_format: Number(match[4]) };
}

/**
 * Compares versions by semver precedence: the dotted core numerically
 * (`0.10.0` > `0.5.0`), then a pre-release (`0.5.0-rc1`) before its release,
 * pre-releases by their dot-separated identifiers; build metadata (`+…`) is
 * ignored.
 */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const bare = v.replace(/^v/, "").split("+")[0] ?? "";
    const dash = bare.indexOf("-");
    const core = dash < 0 ? bare : bare.slice(0, dash);
    return {
      core: core.split(".").map((p) => Number.parseInt(p, 10) || 0),
      pre: dash < 0 ? [] : bare.slice(dash + 1).split("."),
    };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.core.length, y.core.length); i++) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d !== 0) return d;
  }
  // A release outranks any of its pre-releases.
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) {
      const d = Number(p) - Number(q);
      if (d !== 0) return d;
    } else if (pn !== qn) {
      return pn ? -1 : 1;
    } else if (p !== q) {
      return p < q ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Whether a version has a pre-release part (`0.14.0-rc.1`; not `0.14.0+a-b`,
 * whose hyphen is build metadata). Engines are never offered one (§4.6).
 */
export function isPrerelease(version: string): boolean {
  return (version.split("+")[0] ?? "").includes("-");
}

/**
 * The version a binary's `--version` printed: `0.13.1` of
 * `0.13.1 contract 1-1`; the first line as it is when it names no contract
 * (a build from before §4.6 prints only its version).
 */
export function versionOfOutput(output: string): string {
  const line = output.trim().split("\n")[0]?.trim() ?? "";
  if (!/\scontract\s/.test(` ${line} `)) return line;
  return parseVersionLine(line)?.version ?? line;
}
