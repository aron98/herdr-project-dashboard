/** The details of a refusal for the contract (§4.6), apart from `version.ts`, which stays free of zod. */
import { z } from "zod";

/** The details of a 409 `contract_mismatch` (§4.6). */
export const ContractMismatchDetailsSchema = z.object({
  client_contract: z.int(),
  contract: z.int(),
  min_contract: z.int(),
  version: z.string(),
});
export type ContractMismatchDetails = z.infer<typeof ContractMismatchDetailsSchema>;
