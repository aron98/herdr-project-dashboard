/** Which labels the issue sync takes to an issue (§14.3). Without zod: the views get it too. */
import { NODE_LABEL_PREFIX } from "../model/values.ts";

/** The label prefixes that are the board's in a linked project (§14.3), each a field. */
export const SYNC_LABEL_PREFIXES = {
  type: "type:",
  priority: "priority:",
  risk: "risk:",
  status: "status:",
} as const;
export type PrefixedField = keyof typeof SYNC_LABEL_PREFIXES;

/** The field a label is the value of, if it has one of the board's prefixes. */
export function prefixedField(label: string): PrefixedField | undefined {
  for (const [field, prefix] of Object.entries(SYNC_LABEL_PREFIXES)) {
    if (label.startsWith(prefix)) return field as PrefixedField;
  }
  return undefined;
}

/**
 * Whether a ticket's label goes to its issue: not a `node:` label, which
 * names the person's machines, nor one with the board's prefixes, which
 * stay local (§14.3).
 */
export function isSyncedLabel(label: string): boolean {
  return !label.startsWith(NODE_LABEL_PREFIX) && prefixedField(label) === undefined;
}
