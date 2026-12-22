/**
 * Shared building blocks for the model schemas.
 *
 * Convention: model types use the field names of the files and the API
 * (`depends_on`, `not_before`, …), so no mapping layer sits between the data
 * folder, the HTTP API and the mods (decision D33).
 *
 * Schemas validate; they never fill in defaults. Defaults are layered later
 * (built-in < global config < project config, §12.2), so a parsed value says
 * exactly what the file says. The default values live in exported constants.
 */
import { z } from "zod";
import { DEFAULT_PRIORITY, RISKS, TICKET_TYPES } from "./values.ts";

export { DEFAULT_PRIORITY, RISKS, TICKET_TYPES };

/**
 * A string that isn't empty or only whitespace. It checks without trimming,
 * so the parsed value is exactly the input (round trips, D33).
 */
export const NonBlankStringSchema = z
  .string()
  .refine((s) => s.trim().length > 0, { message: "must not be blank" });

/** `<PREFIX>-<n>` (§5.2), such as `DASH-42`. */
export const TICKET_KEY_PATTERN = /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/;
/** The `<PREFIX>` part of a ticket key (§12.2 `key_prefix`). */
export const KEY_PREFIX_PATTERN = /^[A-Z][A-Z0-9]*$/;
/** Lower-case identifiers: project slugs, schedule ids, state ids, node and profile names. */
export const ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
/** Durations such as `30s`, `2m`, `7d` (§12). */
export const DURATION_PATTERN = /^[1-9][0-9]*(ms|s|m|h|d|w)$/;

export const TicketKeySchema = z.string().regex(TICKET_KEY_PATTERN, "must look like PREFIX-<n>");
export type TicketKey = z.infer<typeof TicketKeySchema>;

export const KeyPrefixSchema = z
  .string()
  .regex(KEY_PREFIX_PATTERN, "must be upper-case letters and digits, starting with a letter");

export const IdSchema = z
  .string()
  .regex(
    ID_PATTERN,
    "must be lower-case letters, digits, '-' or '_', starting with a letter or digit",
  );

export const DurationSchema = z
  .string()
  .regex(DURATION_PATTERN, "must be a duration like 30s or 7d");

const DURATION_UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** A duration such as `2d` in milliseconds; throws if it doesn't match {@link DURATION_PATTERN}. */
export function durationMs(duration: string): number {
  const match = DURATION_PATTERN.exec(duration);
  if (!match) throw new Error(`not a duration: ${duration}`);
  const unit = match[1] as keyof typeof DURATION_UNIT_MS;
  return Number(duration.slice(0, -unit.length)) * DURATION_UNIT_MS[unit];
}

/** An ISO 8601 date-time with an offset (`2026-11-29T16:40:00Z`). */
export const DateTimeSchema = z.iso.datetime({ offset: true });
/** A calendar date (`2026-12-05`) or a date-time. */
export const DateOrDateTimeSchema = z.union([z.iso.date(), DateTimeSchema]);

export const TicketTypeSchema = z.enum(TICKET_TYPES);
export type TicketType = z.infer<typeof TicketTypeSchema>;

export const RiskSchema = z.enum(RISKS);
export type Risk = z.infer<typeof RiskSchema>;

export const PrioritySchema = z.int().min(1).max(4);
export type Priority = z.infer<typeof PrioritySchema>;

export const ACTORS = ["human", "agent", "system"] as const;
export const ActorSchema = z.enum(ACTORS);
export type Actor = z.infer<typeof ActorSchema>;

/** Rejects arrays with repeated entries, naming the first repeat. */
export function uniqueItems<T>(
  items: readonly T[],
  ctx: z.RefinementCtx,
  path: PropertyKey[] = [],
) {
  const seen = new Set<T>();
  for (const [i, item] of items.entries()) {
    if (seen.has(item)) {
      ctx.addIssue({
        code: "custom",
        message: `duplicate entry ${String(item)}`,
        path: [...path, i],
      });
    }
    seen.add(item);
  }
}

/**
 * A node capability, or a run's requirement of one (§4.3, §7.3): free text
 * chosen by the person, such as `company-vpn` or `bitbucket:company`,
 * without spaces or commas.
 */
export const CapabilitySchema = z
  .string()
  .regex(/^[^\s,]+$/, "a capability is a name without spaces or commas, like company-vpn");
export type Capability = z.infer<typeof CapabilitySchema>;

/** A list of capabilities, each once. */
export const CapabilitiesSchema = z
  .array(CapabilitySchema)
  .superRefine((items, ctx) => uniqueItems(items, ctx));

/** A GitHub repository's name, `owner/name` (§14.1). */
export const RepoNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "must be owner/name, a repository on github.com")
  .refine((name) => ![".", ".."].includes(name.slice(name.indexOf("/") + 1)), {
    message: "must be owner/name, a repository on github.com",
  });
