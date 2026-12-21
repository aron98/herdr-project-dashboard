/**
 * The harnesses an agent profile can name, and the rules for its `model` and
 * `effort` (§7.9, §12.1, D87). They are omac-herdr's own (its SPEC §4.1 step
 * 5a, version 0.5.0), checked whatever the profile's sandbox, so a profile
 * that is valid stays valid when it switches between `none` and `omac`.
 */

/** The harnesses, as an omac profile's `argv` names them. */
export const HARNESSES = ["claude", "opencode"] as const;
export type Harness = (typeof HARNESSES)[number];

/** omac-herdr's name for each harness (`omac-herdr start <harness>`). */
export const OMAC_HARNESS_NAMES: Readonly<Record<Harness, string>> = {
  claude: "claude-code",
  opencode: "opencode",
};

/** Each harness's reasoning efforts (omac-herdr 0.5.0). */
export const HARNESS_EFFORTS: Readonly<Record<Harness, readonly string[]>> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  opencode: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
};

/** A model name: a letter or digit, then up to 127 letters, digits and `. _ - / : @`. */
const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,127}$/;
/** A model's `#variant` (OpenCode's request presets). */
const MODEL_VARIANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

/** The harness a command runs, by the base name of `argv[0]`; `undefined` for any other. */
export function harnessOf(command: string): Harness | undefined {
  const base = command.slice(command.lastIndexOf("/") + 1);
  return (HARNESSES as readonly string[]).includes(base) ? (base as Harness) : undefined;
}

/** What {@link profileProblems} reads of a profile. */
export interface HarnessProfile {
  argv: readonly string[];
  sandbox?: "none" | "omac" | undefined;
  model?: string | undefined;
  effort?: string | undefined;
}

export interface ProfileProblem {
  path: "argv" | "model" | "effort";
  message: string;
}

/**
 * What is wrong with a profile's harness, `model` and `effort` (§7.9, §12.1):
 *
 * - an omac profile's `argv` is just the harness, `["claude"]` or `["opencode"]`;
 * - without a sandbox, `model` and `effort` are only for Claude Code (whose
 *   own `--model` and `--effort` the profile then mustn't also have in `argv`);
 * - the values follow omac-herdr's rules for the harness.
 */
export function profileProblems(profile: HarnessProfile): ProfileProblem[] {
  const { argv, model, effort } = profile;
  const problems: ProfileProblem[] = [];
  let harness: Harness | undefined;
  if (profile.sandbox === "omac") {
    harness =
      argv.length === 1 && (HARNESSES as readonly string[]).includes(argv[0] as string)
        ? (argv[0] as Harness)
        : undefined;
    if (harness === undefined) {
      problems.push({
        path: "argv",
        message:
          'an omac profile\'s argv names the harness and nothing else: ["claude"] or ["opencode"]; ' +
          "omac-herdr builds its command line, and model and effort have their own keys (§7.9)",
      });
      return problems;
    }
  } else {
    harness = harnessOf(argv[0] ?? "");
    if (model === undefined && effort === undefined) return problems;
    if (harness !== "claude") {
      const why =
        harness === "opencode"
          ? 'OpenCode\'s interactive interface has no --model; use sandbox = "omac", where omac-herdr sets it (§7.9)'
          : `the engine knows the flags of Claude Code only; put ${JSON.stringify(argv[0])}'s own flags in argv`;
      for (const key of ["model", "effort"] as const) {
        if (profile[key] !== undefined) {
          problems.push({
            path: key,
            message: `${key} needs a claude command without a sandbox: ${why} (§12.1)`,
          });
        }
      }
      return problems;
    }
    for (const key of ["model", "effort"] as const) {
      const flag = `--${key}`;
      if (
        profile[key] !== undefined &&
        argv.slice(1).some((a) => a === flag || a.startsWith(`${flag}=`))
      ) {
        problems.push({
          path: key,
          message: `${key} is set and argv has ${flag} too; keep one of them (§12.1)`,
        });
      }
    }
  }
  return [...problems, ...valueProblems(harness, model, effort)];
}

/** omac-herdr's rules for a harness's `model` and `effort` (its SPEC §4.1 step 5a). */
export function valueProblems(
  harness: Harness,
  model: string | undefined,
  effort: string | undefined,
): ProfileProblem[] {
  const problems: ProfileProblem[] = [];
  const name = harness === "claude" ? "Claude Code" : "OpenCode";
  const hash = model?.indexOf("#") ?? -1;
  if (model !== undefined) {
    const base = hash === -1 ? model : model.slice(0, hash);
    const variant = hash === -1 ? undefined : model.slice(hash + 1);
    if (
      !MODEL_NAME_PATTERN.test(base) ||
      (variant !== undefined && !MODEL_VARIANT_PATTERN.test(variant))
    ) {
      problems.push({
        path: "model",
        message:
          `${JSON.stringify(model)} isn't a model name omac-herdr takes: letters, digits and . _ - / : @, ` +
          "starting with a letter or digit, at most 128, optionally #variant (§12.1)",
      });
    } else if (harness === "claude" && variant !== undefined) {
      problems.push({
        path: "model",
        message: `Claude Code takes no #variant (${JSON.stringify(model)}); use effort (§12.1)`,
      });
    } else if (harness === "opencode") {
      const slash = base.indexOf("/");
      const rest = slash === -1 ? "" : base.slice(slash + 1);
      if (rest === "" || rest.startsWith("/")) {
        problems.push({
          path: "model",
          message: `OpenCode needs provider/model, for example anthropic/claude-sonnet-4-5, not ${JSON.stringify(model)} (§12.1)`,
        });
      }
    }
  }
  if (effort !== undefined) {
    const levels = HARNESS_EFFORTS[harness];
    if (!levels.includes(effort)) {
      problems.push({
        path: "effort",
        message: `${name} takes the effort ${levels.join(", ")}, not ${JSON.stringify(effort)} (§12.1)`,
      });
    } else if (hash !== -1) {
      problems.push({
        path: "effort",
        message: "give the effort either as effort or as the model's #variant, not both (§12.1)",
      });
    } else if (harness === "opencode" && model === undefined) {
      problems.push({
        path: "effort",
        message: "OpenCode's effort picks a variant of the model, so it needs model (§12.1)",
      });
    }
  }
  return problems;
}
