/**
 * The version contract on the engine's side (§4.6): the contracts it serves,
 * and the check every request (and every WebSocket's first message) passes
 * after its credential and before anything else. A client outside
 * `min_contract`…`contract` gets a 409 `contract_mismatch` (a WebSocket is
 * closed with 4426) and changes nothing.
 */
import {
  BOARD_CONTRACT,
  BOARD_MIN_CONTRACT,
  CONTRACT_HEADER,
  CONTRACT_MISMATCH,
  type ContractMismatchDetails,
  type ContractRange,
  contractSkew,
  DEFAULT_CLIENT_CONTRACT,
  describeContractRange,
  parseContractHeader,
} from "@herdr-board/core";
import { ApiError, badRequest } from "./errors.ts";
import { ENGINE_VERSION } from "./version.ts";

/** The engine's version and the contracts it serves. */
export interface EngineContract extends ContractRange {
  version: string;
}

/** This engine's: the contract of the source it was built from. */
export const ENGINE_CONTRACT: EngineContract = Object.freeze({
  version: ENGINE_VERSION,
  contract: BOARD_CONTRACT,
  min_contract: BOARD_MIN_CONTRACT,
});

/** The endpoints every client may use whatever its contract, so it can still report and update. */
export function isContractExempt(method: string, pathname: string): boolean {
  if (pathname === "/v1/health") return method === "GET" || method === "HEAD";
  return pathname === "/v1/engine/update" || pathname.startsWith("/v1/engine/update/");
}

/** The details of a refusal for `client`. */
export function mismatchDetails(client: number, engine: EngineContract): ContractMismatchDetails {
  return {
    client_contract: client,
    contract: engine.contract,
    min_contract: engine.min_contract,
    version: engine.version,
  };
}

/**
 * Why a client of contract `client` is refused, or `undefined` if it is
 * served. Short enough for a WebSocket's close reason (123 bytes).
 */
export function contractRefusal(client: number, engine: EngineContract): string | undefined {
  const skew = contractSkew(client, engine);
  if (skew === undefined) return undefined;
  return (
    `contract ${client} is ${skew === "client_old" ? "older" : "newer"} than engine ` +
    `${engine.version} serves (${describeContractRange(engine)})`
  );
}

/**
 * Refuses a request whose `Board-Contract` the engine doesn't serve (or that
 * isn't a number); returns the client's contract.
 */
export function checkRequestContract(request: Request, engine: EngineContract): number {
  const header = request.headers.get(CONTRACT_HEADER);
  const client = parseContractHeader(header);
  if (client === undefined) {
    throw badRequest("invalid_request", `${CONTRACT_HEADER} must be a whole number of 1 or more`, {
      field: CONTRACT_HEADER,
    });
  }
  checkContract(client, engine);
  return client;
}

/** Refuses a client of contract `client` that the engine doesn't serve. */
export function checkContract(client: number, engine: EngineContract): void {
  const refusal = contractRefusal(client, engine);
  if (refusal === undefined) return;
  throw new ApiError(409, CONTRACT_MISMATCH, refusal, mismatchDetails(client, engine));
}

/** A WebSocket's first message's contract: absent, the default. */
export function helloContract(contract: number | undefined): number {
  return contract ?? DEFAULT_CLIENT_CONTRACT;
}
