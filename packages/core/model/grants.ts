/**
 * `runtime/grants.json` (§5.1, §7.12): the elevations the person approved,
 * by project slug and ticket key, each until the run it is for starts.
 */
import { z } from "zod";
import { DateTimeSchema, IdSchema, TicketKeySchema } from "./common.ts";
import { PermissionRequesterSchema, PermissionSetNameSchema } from "./permissions.ts";

/** What the person approved for a ticket's next implementation run. */
export const GrantSchema = z.strictObject({
  /** The approved sets. */
  sets: z.array(PermissionSetNameSchema).min(1),
  /**
   * Every set the ticket asked for since the approval, without the ones
   * removed: one it asks for beyond these was added, which cancels the grant.
   */
  requested: z.array(PermissionSetNameSchema),
  approved_at: DateTimeSchema,
  /** Who had asked for each approved set, and why. */
  asked: z.array(
    z.strictObject({
      set: PermissionSetNameSchema,
      by: PermissionRequesterSchema,
      reason: z.string().optional(),
    }),
  ),
});
export type Grant = z.infer<typeof GrantSchema>;

export const GrantsFileSchema = z.record(IdSchema, z.record(TicketKeySchema, GrantSchema));
export type GrantsFile = z.infer<typeof GrantsFileSchema>;
