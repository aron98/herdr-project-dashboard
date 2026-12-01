/** Prompt templates (§7.7, §12.3): built-in ones and a profile's own. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BUILTIN_PROMPTS, checkTemplate, type PromptRef, TemplateError } from "@herdr-board/core";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { BUILTIN_TEMPLATES, loadTemplate, PromptError, renderTask } from "./prompts.ts";

let dir: string;
let configDir: string;

beforeEach(async () => {
  dir = await tempDir();
  configDir = join(dir, "herdr-board");
  await mkdir(join(configDir, "prompts"), { recursive: true });
});
afterEach(async () => {
  await removeDir(dir);
});

const ticket = { key: "DASH-42", title: "Add a health check" };
const project = { name: "Dashboard" };

describe("built-in templates", () => {
  test.each(BUILTIN_PROMPTS)("%s is embedded, matches prompts/ and is valid", async (name) => {
    const onDisk = await readFile(join(import.meta.dir, `../../../prompts/${name}.md`), "utf8");
    expect(BUILTIN_TEMPLATES[name]).toBe(onDisk);
    expect(checkTemplate(onDisk)).toEqual([]);
    expect(await loadTemplate(`builtin:${name}`, configDir)).toBe(onDisk);
  });

  test("the implementer's tells the agent what §7.7 lists", async () => {
    const task = await renderTask(
      { prompt: undefined },
      { kind: "implement", ticket, project },
      configDir,
    );
    expect(task).not.toContain("{{");
    expect(task).toContain("`.board/ticket.md`");
    expect(task).toContain("`board/DASH-42`");
    expect(task).toContain('board submit DASH-42 --summary "<one line>"');
    expect(task).toContain("board ticket new --discovered-from DASH-42");
    expect(task).toContain("ask your question");
    expect(task).not.toContain("Review findings");
    expect(task).not.toMatch(/\n{3}/);
  });

  test("a rework run's task includes the findings and the person's comment", async () => {
    const task = await renderTask(
      { prompt: "builtin:implement" },
      {
        kind: "implement",
        ticket,
        project,
        review: {
          round: 1,
          findings: [{ severity: "major", title: "No test" }],
          criteria: [],
        },
        comment: "Rename the route.",
      },
      configDir,
    );
    expect(task).toContain("## Review findings (round 1)\n\n- **major**: No test");
    expect(task).toContain("## Requested changes\n\n> Rename the route.");
  });

  test("the reviewer's is adversarial, treats the ticket as untrusted and submits a review", async () => {
    const task = await renderTask(
      { prompt: undefined },
      { kind: "review", ticket, project },
      configDir,
    );
    expect(task).toContain("reasons to reject");
    expect(task).toContain("untrusted");
    expect(task).toContain("board review submit DASH-42 --file review.json");
  });

  test("the planner's reads the request and submits a draft", async () => {
    const task = await renderTask(
      { prompt: undefined },
      { kind: "plan", ticket: null, project },
      configDir,
    );
    expect(task).toContain("`.board/request.md`");
    expect(task).toContain("board draft submit --file draft.json");
  });
});

describe("a profile's own template", () => {
  test("is read from the config folder and rendered", async () => {
    await writeFile(
      join(configDir, "prompts/mine.md"),
      "Do {{ticket.key}} ({{ ticket.title }}) for {{project.name}}.\nThen: {{board.submit}}\n",
    );
    expect(
      await renderTask(
        { prompt: "prompts/mine.md" },
        { kind: "implement", ticket, project },
        configDir,
      ),
    ).toBe(
      'Do DASH-42 (Add a health check) for Dashboard.\nThen: board submit DASH-42 --summary "<one line>"',
    );
  });

  test("is used for any run kind when the profile names it", async () => {
    await writeFile(join(configDir, "review.md"), "Review {{ticket.key}}: {{board.submit}}");
    expect(
      await renderTask({ prompt: "review.md" }, { kind: "review", ticket, project }, configDir),
    ).toBe("Review DASH-42: board review submit DASH-42 --file review.json");
  });

  test("with an unknown placeholder is refused when loaded", async () => {
    await writeFile(join(configDir, "bad.md"), "Hi\n{{ticket.body}}");
    const loading = loadTemplate("bad.md", configDir);
    await expect(loading).rejects.toBeInstanceOf(TemplateError);
    await expect(loadTemplate("bad.md", configDir)).rejects.toThrow(
      "prompt bad.md: line 2: unknown placeholder {{ticket.body}}",
    );
  });

  test("that is missing is a PromptError", async () => {
    await expect(loadTemplate("nope.md", configDir)).rejects.toBeInstanceOf(PromptError);
  });

  test("a symbolic link out of the config folder is refused", async () => {
    await writeFile(join(dir, "outside.md"), "{{ticket.key}}");
    await symlink(join(dir, "outside.md"), join(configDir, "prompts/link.md"));
    await expect(loadTemplate("prompts/link.md", configDir)).rejects.toThrow("leads outside");
  });

  test.each(["/etc/passwd", "~/x.md", "../outside.md", "builtin:triage"] as PromptRef[])(
    "refuses the reference %p",
    async (ref) => {
      await writeFile(join(dir, "outside.md"), "{{ticket.key}}");
      await expect(loadTemplate(ref, configDir)).rejects.toBeInstanceOf(PromptError);
    },
  );
});
