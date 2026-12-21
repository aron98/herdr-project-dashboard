/**
 * Permission sets (§7.12): what a run may do, named in the global config
 * (`[permissions.<name>]`, §12.1), pre-approved by a project
 * (`[permissions] approved`, §12.2), asked for by a ticket (`permissions`,
 * §5.2) and recorded on each run (§5.3).
 *
 * The schemas here check each value on its own. Rules that need more than
 * one file (a project's sets defined, its profiles sandboxed, its clones
 * kept closed) are in `permissions/index.ts`.
 */
import { z } from "zod";
import { CapabilitiesSchema, DateTimeSchema, NonBlankStringSchema, uniqueItems } from "./common.ts";

/** The set every implementation run gets (§7.12). */
export const DEFAULT_PERMISSION_SET = "default";
/** The set every review, planning and chat run gets, whatever the ticket asks for (§7.12). */
export const READONLY_PERMISSION_SET = "readonly";
/** The two built-in sets: neither is asked for or pre-approved. */
export const BUILTIN_PERMISSION_SETS = [DEFAULT_PERMISSION_SET, READONLY_PERMISSION_SET] as const;

/** Set names are lower case letters, digits and `-` (§7.12). */
export const PERMISSION_SET_NAME_PATTERN = /^[a-z0-9-]+$/;

export const PermissionSetNameSchema = z
  .string()
  .regex(
    PERMISSION_SET_NAME_PATTERN,
    "a permission set's name is lower case letters, digits and -",
  );

/**
 * A folder or file on the node (`read`, `write`): absolute, or under the
 * node's home folder (`~` or `~/…`), without `.` or `..` segments, so what
 * it names can be checked against the folders §7.12 keeps closed. Entries
 * are literal: `*`, `?` and `[` are refused, so no sandbox can read one as
 * a pattern that matches a closed folder.
 */
export const PermissionPathSchema = z
  .string()
  .min(1)
  .refine((path) => path === "~" || path.startsWith("~/") || path.startsWith("/"), {
    message: "a path is absolute or starts with ~/ (the node's home folder)",
  })
  .refine((path) => !path.split("/").some((segment) => segment === "." || segment === ".."), {
    message: "a path has no . or .. segments",
  })
  .refine((path) => !/[\0\n]/.test(path), { message: "a path has no NUL or newline" })
  .refine((path) => !/[*?[]/.test(path), {
    message: "a path is literal: it has no *, ? or [",
  });

/** `host` or `host:port`; the host may start with `*.` for its subdomains (§7.12). */
const NETWORK_HOST =
  /^(\*\.)?[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*(:[0-9]{1,5})?$/;

export const NetworkHostSchema = z
  .string()
  .regex(NETWORK_HOST, "a host is host or host:port, like registry.npmjs.org or *.example.com:443")
  .refine(
    (host) => {
      if (!NETWORK_HOST.test(host)) return true;
      const colon = host.lastIndexOf(":");
      if (colon < 0) return true;
      const port = Number(host.slice(colon + 1));
      return port >= 1 && port <= 65535;
    },
    { message: "the port must be between 1 and 65535" },
  );

/** An omac skill or secret's name: no spaces, slashes or commas. */
const OmacNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "a name of letters, digits, '.', '_' or '-'");

/** A list of `item`s, each once. */
function uniqueList<T extends z.ZodType<string>>(item: T) {
  return z.array(item).superRefine((items, ctx) => uniqueItems(items, ctx));
}

/** One `[permissions.<name>]` table (§7.12, §12.1). Every key adds to the default. */
export const PermissionSetSchema = z.strictObject({
  /** One line the views and the sign-off item show. */
  description: NonBlankStringSchema.optional(),
  /** Folders and files the run may read, beyond the worktree and the harness's own. */
  read: uniqueList(PermissionPathSchema).optional(),
  /** Folders the run may write, beyond the worktree: shared with the node. */
  write: uniqueList(PermissionPathSchema).optional(),
  /** Hosts the run may reach, beyond the default's. */
  network: uniqueList(NetworkHostSchema).optional(),
  /** omac skills mounted into the sandbox, beyond `board-bridge`. */
  skills: uniqueList(OmacNameSchema).optional(),
  /** Names of omac secrets passed into the sandbox. */
  secrets: uniqueList(OmacNameSchema).optional(),
  /** The run may push to the project's SSH remote itself. */
  git_push: z.boolean().optional(),
  /** Capabilities a run granted this set needs on its node (§7.3). */
  requires: CapabilitiesSchema.optional(),
});
export type PermissionSet = z.infer<typeof PermissionSetSchema>;

/** `[permissions.<name>]` of `config.toml`. */
export const PermissionSetsSchema = z.record(PermissionSetNameSchema, PermissionSetSchema);
export type PermissionSets = z.infer<typeof PermissionSetsSchema>;

/** A project's `[permissions]` (§12.2): the sets its tickets get without sign-off. */
export const ProjectPermissionsSchema = z.strictObject({
  approved: uniqueList(PermissionSetNameSchema).optional(),
});
export type ProjectPermissions = z.infer<typeof ProjectPermissionsSchema>;

// ── A ticket's requests (§5.2) ────────────────────────────────────────────────

/** Who asked for a set: the person, a schedule or an agent run (§7.12). */
export const PermissionRequesterSchema = z
  .string()
  .regex(
    /^(human|schedule:[a-z0-9][a-z0-9_-]*|agent:[^\s]+)$/,
    "who asked is human, schedule:<id> or agent:<run>",
  );
export type PermissionRequester = z.infer<typeof PermissionRequesterSchema>;

/** One request as written: a bare name (asked by `human`) or the set with who asked and why. */
export const PermissionRequestEntrySchema = z.union([
  PermissionSetNameSchema,
  z.strictObject({
    set: PermissionSetNameSchema,
    by: PermissionRequesterSchema,
    reason: NonBlankStringSchema.optional(),
  }),
]);
export type PermissionRequestEntry = z.infer<typeof PermissionRequestEntrySchema>;

/** A ticket's `permissions`: each set once. */
export const PermissionRequestsSchema = z
  .array(PermissionRequestEntrySchema)
  .superRefine((entries, ctx) =>
    uniqueItems(
      entries.map((e) => (typeof e === "string" ? e : e.set)),
      ctx,
    ),
  );

/** A request with who asked filled in. */
export interface PermissionRequest {
  set: string;
  by: PermissionRequester;
  reason?: string;
}

/** A ticket's requests, a bare name read as asked by `human` (§5.2). */
export function permissionRequests(ticket: {
  permissions?: readonly PermissionRequestEntry[] | null | undefined;
}): PermissionRequest[] {
  return (ticket.permissions ?? []).map((entry) =>
    typeof entry === "string"
      ? { set: entry, by: "human" }
      : {
          set: entry.set,
          by: entry.by,
          ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        },
  );
}

// ── A run's sets (§5.3) ───────────────────────────────────────────────────────

/** An elevation the person approved for a run (§7.12): filled in by M16.3's sign-off. */
export const RunElevationSchema = z.looseObject({
  sets: z.array(PermissionSetNameSchema).min(1),
  approved_at: DateTimeSchema,
  /** The `elevation` item's Approve, or a restart (§7.8). */
  how: z.enum(["elevation", "restart"]),
  /** Who had asked for each set, and why. */
  asked: z
    .array(
      z.looseObject({
        set: PermissionSetNameSchema,
        by: PermissionRequesterSchema,
        reason: z.string().optional(),
      }),
    )
    .optional(),
});

/** What a run was granted (§5.3, §7.12). */
export const RunPermissionsSchema = z.looseObject({
  /** The granted sets, `default` or `readonly` first. */
  sets: z.array(PermissionSetNameSchema).min(1),
  /** Those of {@link sets} the project pre-approved. */
  pre_approved: z.array(PermissionSetNameSchema),
  elevation: RunElevationSchema.optional(),
  /** `false` without a sandbox: nothing holds the run to its sets. */
  enforced: z.boolean(),
});
export type RunPermissions = z.infer<typeof RunPermissionsSchema>;

/** A run that ended to ask for more (§7.12): the sets and the reason. */
export const ElevationRequestedSchema = z.looseObject({
  sets: z.array(PermissionSetNameSchema).min(1),
  reason: z.string(),
});
