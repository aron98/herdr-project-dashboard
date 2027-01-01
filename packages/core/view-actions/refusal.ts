/** Reading an engine's refusal (§13.3), from the web's `ApiFailure` or a mod's `BoardApiError`. */

type ErrorLike =
  | { message?: unknown; code?: unknown; details?: Record<string, unknown> }
  | null
  | undefined;

export interface FormProblems {
  /** A line for the whole form. */
  message: string;
  /** The problems by the form's field. */
  fields: Map<string, string[]>;
}

export function codeOf(error: unknown): string | undefined {
  const code = (error as ErrorLike)?.code;
  return typeof code === "string" ? code : undefined;
}

export function detailsOf(error: unknown): Record<string, unknown> {
  const details = (error as ErrorLike)?.details;
  return typeof details === "object" && details !== null ? details : {};
}

export function messageOf(error: unknown): string {
  const message = (error as ErrorLike)?.message;
  return typeof message === "string" && message !== "" ? message : String(error);
}

/** The engine's problems, each a message and the dotted path it is about. */
export function problemsOf(error: unknown): { field: string | null; message: string }[] {
  const problems = detailsOf(error).problems;
  if (!Array.isArray(problems)) return [];
  return problems.map((p: { field?: unknown; message?: unknown } | null) => ({
    field: typeof p?.field === "string" ? p.field : null,
    message: typeof p?.message === "string" ? p.message : String(p),
  }));
}

/**
 * A refusal as a form shows it: each problem under the field `fieldOf` gives
 * for its path, the others in the line for the whole form.
 *
 * @param failed What didn't happen, such as `Not saved`.
 */
export function formProblems(
  error: unknown,
  failed: string,
  fieldOf: (path: string) => { field: string; label: string; entry?: string } | null,
): FormProblems {
  const fields = new Map<string, string[]>();
  const labels = new Set<string>();
  const other: string[] = [];
  for (const { field: path, message } of problemsOf(error)) {
    const at = path === null ? null : fieldOf(path);
    if (at === null) {
      other.push(path === null ? message : `${path}: ${message}`);
      continue;
    }
    labels.add(at.label);
    const text = at.entry === undefined ? message : `${at.entry}: ${message}`;
    fields.set(at.field, [...(fields.get(at.field) ?? []), text]);
  }
  const why =
    other.length > 0
      ? other.join("; ")
      : labels.size > 0
        ? `${[...labels].join(", ")} ${labels.size === 1 ? "has a problem" : "have problems"}`
        : messageOf(error);
  return { message: `${failed}: ${why}`, fields };
}

/** The problems left once `field` is edited again: that field's are stale. */
export function withoutField(
  problems: ReadonlyMap<string, string[]>,
  field: string,
): Map<string, string[]> {
  const left = new Map(problems);
  left.delete(field);
  return left;
}
