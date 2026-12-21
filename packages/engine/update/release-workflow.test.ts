/** The release workflow's signing (plan §6, spec §4.6); its build is checked in build.test.ts. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTestKey, signMinisign } from "./minisign.test-helpers.ts";
import { sha256Hex } from "./release.ts";
import { verifyFolder } from "./verify-release.ts";

const root = join(import.meta.dir, "..", "..", "..");
const text = readFileSync(join(root, ".github", "workflows", "release.yml"), "utf8");
/** The workflow without its comments. */
const workflow = text.replace(/^\s*#.*$/gm, "");

/** One job's lines, from its `  <name>:` to the next job. */
function job(name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start).toBeGreaterThan(0);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

describe("release workflow: signing", () => {
  const sign = job("sign");
  const publish = job("publish");
  const build = job("build");

  test("only the sign job, in the release environment, gets the key and its password", () => {
    expect(sign).toContain("environment: release");
    expect(sign).toContain(`MINISIGN_SECRET_KEY: ${"$"}{{ secrets.MINISIGN_SECRET_KEY }}`);
    expect(sign).toContain(`MINISIGN_PASSWORD: ${"$"}{{ secrets.MINISIGN_PASSWORD }}`);
    expect([...workflow.matchAll(/secrets\.MINISIGN_/g)]).toHaveLength(2);
    expect(build).not.toContain("environment:");
    expect(publish).not.toContain("environment:");
  });

  test("the sign job runs no code from the repository and never prints the secrets", () => {
    expect(sign).not.toContain("actions/checkout");
    expect(sign).not.toMatch(/bun (install|run|test)/);
    expect(sign).not.toMatch(/set -x|echo .*MINISIGN|cat "\$key"/);
    expect(sign).toContain('key="$RUNNER_TEMP/minisign.key"');
    expect(sign).toContain("umask 077");
    expect(sign).toContain(`trap 'rm -f "$key"' EXIT`);
    expect(sign).toContain("path: dist/SHA256SUMS*.minisig");
  });

  test("signs SHA256SUMS into SHA256SUMS.minisig with the trusted comment the engine requires", () => {
    expect(sign).toContain('minisign -S -s "$key" -m SHA256SUMS -x SHA256SUMS.minisig');
    expect(sign).toContain('-t "herdr-board $GITHUB_REF_NAME $date"');
    expect(sign).toContain('date="$(date -u +%Y-%m-%dT%H:%M:%SZ)"');
  });

  test("verifies with the committed key, the tag and every asset, then publishes the signature", () => {
    expect(publish).toContain("needs: sign");
    const verify = publish.indexOf('bun run verify-release dist --tag "$GITHUB_REF_NAME" --all');
    expect(verify).toBeGreaterThan(0);
    expect(verify).toBeLessThan(publish.indexOf("gh release"));
    expect(publish).toContain("dist/SHA256SUMS*.minisig");
  });

  test("builds board-mods.tar.gz into SHA256SUMS and publishes it (spec §4.6)", () => {
    const archive = build.indexOf("tar -czf dist/board-mods.tar.gz");
    expect(archive).toBeGreaterThan(0);
    expect(archive).toBeLessThan(build.indexOf("sha256sum board-* > SHA256SUMS"));
    expect(publish).toContain("dist/board-mods.tar.gz");
  });

  test("the smoke test reads the version from the first word of --version", () => {
    expect(build).toContain(`version="$("$bin" --version | cut -d' ' -f1)"`);
  });

  describe("a release in the workflow's format verifies", () => {
    let folder: string;
    beforeEach(async () => {
      folder = await mkdtemp(join(tmpdir(), "release-workflow-"));
    });
    afterEach(async () => {
      await rm(folder, { recursive: true, force: true });
    });

    test("with the trusted comment its shell writes", async () => {
      const tag = "v0.13.0";
      const date = Bun.spawnSync(["date", "-u", "+%Y-%m-%dT%H:%M:%SZ"]).stdout.toString().trim();
      const template = /-t "([^"]+)"/.exec(sign)?.[1] ?? "";
      const comment = template.replace("$GITHUB_REF_NAME", tag).replace("$date", date);
      const engine = new TextEncoder().encode("engine");
      const sums = `${sha256Hex(engine)}  board-engine-linux-x64\n`;
      const key = makeTestKey();
      await writeFile(join(folder, "board-engine-linux-x64"), engine);
      await writeFile(join(folder, "SHA256SUMS"), sums);
      await writeFile(
        join(folder, "SHA256SUMS.minisig"),
        signMinisign(new TextEncoder().encode(sums), key, comment),
      );
      const result = await verifyFolder({ folder, tag, all: true, keys: [key.publicKey] });
      expect(result.release).toMatchObject({ version: "0.13.0", date });
    });
  });
});
