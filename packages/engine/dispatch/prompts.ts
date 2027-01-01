/**
 * Loading prompt templates (§7.7, §12.3): the built-in ones from `prompts/`,
 * embedded at build time, and a profile's own from `~/.config/herdr-board/`.
 */
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  type BUILTIN_PROMPTS,
  checkTemplate,
  type PromptContext,
  type PromptRef,
  PromptRefSchema,
  promptRef,
  promptValues,
  type ResolvedProfile,
  renderTemplate,
  TemplateError,
} from "@herdr-board/core";
import chat from "../../../prompts/chat.md" with { type: "text" };
import implement from "../../../prompts/implement.md" with { type: "text" };
import plan from "../../../prompts/plan.md" with { type: "text" };
import review from "../../../prompts/review.md" with { type: "text" };

/** The built-in templates' text, by name. */
export const BUILTIN_TEMPLATES: Readonly<Record<(typeof BUILTIN_PROMPTS)[number], string>> = {
  implement,
  review,
  plan,
  chat,
};

/** A template that can't be used: missing, unreadable, outside the config folder. */
export class PromptError extends Error {
  override readonly name = "PromptError";
}

/**
 * The text of the template `ref` names, checked: a path must stay inside
 * `configDir` once symbolic links are followed, and every placeholder must be
 * known. Throws a {@link PromptError} or a {@link TemplateError}.
 */
export async function loadTemplate(ref: PromptRef, configDir: string): Promise<string> {
  const parsed = PromptRefSchema.safeParse(ref);
  if (!parsed.success) {
    throw new PromptError(`prompt ${ref}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  }
  let text: string;
  if (ref.startsWith("builtin:")) {
    text = BUILTIN_TEMPLATES[ref.slice(8) as keyof typeof BUILTIN_TEMPLATES];
  } else {
    const path = await insideConfigDir(ref, configDir);
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      throw new PromptError(`prompt ${ref}: can't read ${path}: ${(error as Error).message}`);
    }
  }
  const issues = checkTemplate(text);
  if (issues.length > 0) throw new TemplateError(issues, `prompt ${ref}`);
  return text;
}

/** The real path of `ref`; refuses one a symbolic link takes out of `configDir`. */
async function insideConfigDir(ref: string, configDir: string): Promise<string> {
  let root: string;
  let path: string;
  try {
    root = await realpath(configDir);
    path = await realpath(resolve(root, ref));
  } catch (error) {
    throw new PromptError(`prompt ${ref}: not found in ${configDir}: ${(error as Error).message}`);
  }
  const rel = relative(root, path);
  if (rel === "" || rel.split(sep)[0] === ".." || isAbsolute(rel)) {
    throw new PromptError(`prompt ${ref}: leads outside ${configDir}`);
  }
  return path;
}

/** The task a run's agent gets: its profile's template, rendered for the run. */
export async function renderTask(
  profile: Pick<ResolvedProfile, "prompt">,
  context: PromptContext,
  configDir: string,
): Promise<string> {
  const ref = promptRef(profile, context.kind);
  const template = await loadTemplate(ref, configDir);
  return renderTemplate(template, promptValues(context), `prompt ${ref}`);
}
