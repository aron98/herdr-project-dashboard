/**
 * The person's omac config (`config.yaml`), which decides how omac starts its
 * sandbox (§7.12). `omac start --profile` replaces only the sandbox profile
 * in its launch command: every other flag there still applies, so
 * `--allow ~/work` would open that folder to every run, whatever its sets
 * say. Pure: the file's text goes in, the reasons not to start come out.
 */
import { parseDocument } from "yaml";

/** What omac's own launch command has before the `--`, beside the sandbox profile. */
const OWN_FLAGS: readonly (readonly string[])[] = [
  ["--allow-file", "{{socket}}"],
  ["--open-port", "{{tcp_port}}"],
  // Before omac 0.17: the launch's own temporary folder, and its skills' variables.
  ["{{tmpdir_flags}}"],
  ["{{per_skill_env_flags}}"],
];

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Why omac's config `text` keeps a run from being held to its sets; empty when it doesn't. */
export function launcherProblems(text: string, harness: string): string[] {
  let config: unknown;
  try {
    const document = parseDocument(text, { merge: true });
    if (document.errors[0] !== undefined) throw document.errors[0];
    config = document.toJS();
  } catch (error) {
    return [`it can't be read: ${String(error).split("\n")[0]}`];
  }
  if (config === null || config === undefined) return [];
  if (!isMap(config)) return ["it isn't a list of settings"];
  const problems: string[] = [];
  const { sandbox, data } = config;
  if (isMap(data) && data.scope !== undefined && data.scope !== null && data.scope !== "global") {
    problems.push(
      `data.scope = ${String(data.scope)}: runs would keep their data in a folder the engine doesn't look at; set it to global or leave it out`,
    );
  }
  if (sandbox === undefined || sandbox === null) return problems;
  if (!isMap(sandbox)) return [...problems, "sandbox isn't a list of settings"];
  const name = sandbox.default_profile || "builtin";
  const profiles = sandbox.profiles ?? {};
  if (typeof name !== "string" || !isMap(profiles)) {
    return [...problems, "sandbox.profiles or sandbox.default_profile can't be understood"];
  }
  const where = `sandbox.profiles.${name}`;
  const profile = Object.hasOwn(profiles, name) ? profiles[name] : undefined;
  if (profile === undefined) {
    // omac's own, or one it refuses itself because nothing defines it.
    return name === "builtin"
      ? problems
      : [...problems, `sandbox.default_profile is ${name}, which isn't omac's own sandbox`];
  }
  if (!isMap(profile)) return [...problems, `${where} isn't a list of settings`];
  const inner = profile.inner_cmd ?? [];
  if (!Array.isArray(inner) || (inner.length > 0 && (inner.length > 1 || inner[0] !== harness))) {
    problems.push(
      `${where}.inner_cmd starts another program than ${harness}, which the engine doesn't look at: leave it out`,
    );
  }
  const reason = commandProblem(profile.command);
  if (reason !== undefined) problems.push(`${where}.command ${reason}`);
  return problems;
}

/** What is wrong with a launch command; it may hold only what omac's own does, and an `env` with variables. */
function commandProblem(command: unknown): string | undefined {
  const words: unknown[] = Array.isArray(command) ? command : [];
  if (words[0] !== "{{self}}" || words[1] !== "sandbox" || words[2] !== "run") {
    return "doesn't start omac's own sandbox ({{self}} sandbox run): use that, or leave the profile out";
  }
  const end = words.indexOf("--");
  if (end < 0) return "has no -- before the program: add it";
  for (let i = 3; i < end; ) {
    const word = String(words[i]);
    // The one omac replaces by the run's.
    if (word === "--profile") i += 2;
    else if (word.startsWith("--profile=")) i += 1;
    else {
      const own = OWN_FLAGS.find((flag) => flag.every((part, n) => words[i + n] === part));
      if (own === undefined) {
        return `has ${word}, which omac would apply to every run beside its sets: remove it, and put what your own sessions need in omac's sandbox profile`;
      }
      i += own.length;
    }
  }
  let rest = words.slice(end + 1).map(String);
  if (rest[0] === "env" || rest[0] === "/usr/bin/env") {
    const after = rest.findIndex((word, i) => i > 0 && !/^[A-Za-z_]\w*=/.test(word));
    rest = after < 0 ? [] : rest.slice(after);
  }
  return rest.length === 2 && rest[0] === "{{inner_cmd}}" && rest[1] === "{{inner_args}}"
    ? undefined
    : "starts something other than {{inner_cmd}} {{inner_args}}, with at most env NAME=value before it: remove the rest";
}
