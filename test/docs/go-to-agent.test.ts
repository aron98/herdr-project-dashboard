/**
 * The spec names every inbox item that offers Go to agent, where it lists the
 * items' actions (§3.1) and where it says what the button does (§7.10).
 */
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { InboxKindSchema } from "../../packages/core/index.ts";
import { offersAgent } from "../../packages/core/run-actions/index.ts";

test("§3.1 and §7.10 name the same items for Go to agent as the views offer it on", async () => {
  const spec = (await readFile(join(import.meta.dir, "../../docs/spec.md"), "utf8")).replace(
    /\s+/g,
    " ",
  );
  const offered = InboxKindSchema.options.filter((kind) =>
    offersAgent({ kind, run: "r_1", rested: true }),
  );
  const places = [
    /- \*\*Go to agent\*\*: opens the agent's terminal.*?(?= - \*\*)/,
    /"Go to agent" is offered on the inbox's.*?\(§3\.1\)/,
  ];
  for (const place of places) {
    const text = spec.match(place)?.[0] ?? "";
    const named = InboxKindSchema.options.filter((kind) => text.includes(`\`${kind}\``));
    expect(named).toEqual(offered);
    expect(text).toContain("`rested`");
  }
});
