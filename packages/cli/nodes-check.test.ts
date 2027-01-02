/**
 * `board nodes check` (§4.7): an agent's command, Claude Code's login and
 * its trust of `worktree_root`, looked at in a temporary home folder.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkWorker, trustedFolder, trustWorktreeRoot } from "./commands/nodes-check.ts";
import { main } from "./main.ts";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "board-check-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const options = (extra: Partial<Parameters<typeof checkWorker>[0]> = {}) => ({
  home,
  env: {},
  worktreeRoot: "~/.herdr-board/worktrees",
  agents: ["claude"],
  which: (command: string) => (command === "claude" ? "/usr/bin/claude" : null),
  ...extra,
});

async function claudeJson(value: unknown): Promise<void> {
  await writeFile(join(home, ".claude.json"), JSON.stringify(value));
}

describe("checkWorker", () => {
  test("an agent missing from the PATH is a problem, and nothing more is asked of it", async () => {
    const findings = await checkWorker(options({ agents: ["codex"] }));
    expect(findings).toEqual([
      {
        check: "agent codex",
        ok: false,
        message: expect.stringContaining("codex isn't on the PATH here"),
      },
    ]);
  });

  test("claude without a login or trust: two problems, saying what to do", async () => {
    const findings = await checkWorker(options());
    expect(findings.map((f) => [f.check, f.ok])).toEqual([
      ["agent claude", true],
      ["login claude", false],
      ["trust claude", false],
    ]);
    expect(findings[1]?.message).toContain("run claude once and log in (/login)");
    expect(findings[2]?.message).toContain(`doesn't trust ${home}/.herdr-board/worktrees`);
    expect(findings[2]?.message).toContain("board nodes check --trust");
  });

  const NOW = Date.parse("2026-12-20T12:00:00Z");
  const HOUR = 3_600_000;
  const TOKENS = { accessToken: "invented-access", refreshToken: "invented-refresh" };
  /** The login finding with this login stored, as Claude Code 2.1.358 stores one. */
  async function stored(login: unknown, platform: NodeJS.Platform = "linux") {
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: login }),
    );
    const finding = (await checkWorker(options({ platform, now: () => new Date(NOW) })))[1];
    // Nothing of a token is ever in what the check says.
    expect(JSON.stringify(finding)).not.toContain("invented");
    return finding;
  }

  test("a working login is logged in", async () => {
    const working = { ...TOKENS, expiresAt: NOW + HOUR, refreshTokenExpiresAt: NOW + 99 * HOUR };
    expect(await stored(working)).toMatchObject({
      check: "login claude",
      ok: true,
      message: "claude is logged in (~/.claude/.credentials.json)",
      login: { state: "valid", changed_at: expect.stringMatching(/^\d{4}-.*Z$/) },
    });
  });

  test("a login that only needs a refresh isn't expired, and is only said to be there", async () => {
    for (const refresh of [{ refreshTokenExpiresAt: NOW + HOUR }, {}]) {
      const finding = await stored({ ...TOKENS, expiresAt: NOW - HOUR, ...refresh });
      expect(finding).toMatchObject({ ok: true, login: { state: "unknown" } });
      expect(finding?.message).toStartWith("claude has a login (");
    }
  });

  test("an expired login is a problem that says how to fix it", async () => {
    for (const login of [
      { ...TOKENS, expiresAt: NOW - 9 * HOUR, refreshTokenExpiresAt: NOW - HOUR },
      { accessToken: "invented-access", expiresAt: NOW - HOUR },
      { accessToken: "", refreshToken: "", expiresAt: 0 },
    ]) {
      const finding = await stored(login);
      expect(finding).toMatchObject({ ok: false, login: { state: "expired" } });
      expect(finding?.message).toContain("claude's login has expired here");
      expect(finding?.message).toContain("log in (/login)");
    }
  });

  test("on macOS the keychain decides, so the file proves neither", async () => {
    const expired = { ...TOKENS, expiresAt: NOW - 9 * HOUR, refreshTokenExpiresAt: NOW - HOUR };
    expect(await stored(expired, "darwin")).toMatchObject({
      ok: true,
      login: { state: "unknown" },
    });
  });

  test("CLAUDE_CONFIG_DIR, which agents inherit, names the login to look at", async () => {
    await stored({ accessToken: "", refreshToken: "" });
    const other = join(home, "other");
    await mkdir(other);
    await writeFile(
      join(other, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { ...TOKENS, expiresAt: NOW + HOUR } }),
    );
    const findings = await checkWorker(
      options({ platform: "linux", now: () => new Date(NOW), env: { CLAUDE_CONFIG_DIR: other } }),
    );
    expect(findings[1]?.login?.state).toBe("valid");
  });

  test("CLAUDE_CONFIG_DIR has the account and the trust too, on macOS as well", async () => {
    const other = join(home, "other");
    await mkdir(other);
    await writeFile(join(other, ".claude.json"), JSON.stringify({ oauthAccount: { id: "x" } }));
    const moved = { home, env: { CLAUDE_CONFIG_DIR: "~/other" } };
    for (const platform of ["darwin", "linux"] as const) {
      const [, login, trust] = await checkWorker(options({ platform, ...moved }));
      expect(login).toMatchObject({
        ok: true,
        message: expect.stringContaining("its account in ~/other/.claude.json"),
        login: { state: "unknown" },
      });
      expect(trust?.ok).toBe(false);
    }
    // --trust writes the file the check and claude read.
    expect(await trustWorktreeRoot(moved, "~/.herdr-board/worktrees")).toBe(true);
    expect((await checkWorker(options(moved)))[2]?.ok).toBe(true);
    expect(await Bun.file(join(home, ".claude.json")).exists()).toBe(false);
    // The account in the home folder isn't the one agents use here.
    await writeFile(join(other, ".claude.json"), "{}");
    await claudeJson({ oauthAccount: { id: "x" } });
    const findings = await checkWorker(options({ platform: "darwin", ...moved }));
    expect(findings[1]?.login?.state).toBe("none");
  });

  test("an API key, Bedrock in its settings or its account is a login it can't judge", async () => {
    const login = async () => (await checkWorker(options()))[1];
    expect((await checkWorker(options({ env: { ANTHROPIC_API_KEY: "k" } })))[1]?.ok).toBe(true);
    await mkdir(join(home, ".claude"));
    await writeFile(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }),
    );
    expect(await login()).toMatchObject({ ok: true, message: expect.stringContaining("BEDROCK") });
    await rm(join(home, ".claude", "settings.json"));
    await claudeJson({ oauthAccount: { emailAddress: "dev@example.com" } });
    const account = await login();
    expect(account).toMatchObject({ ok: true, login: { state: "unknown" } });
    expect(account?.message).not.toContain("dev@example.com");
  });

  test("trust of worktree_root or a folder above it counts", async () => {
    await claudeJson({
      projects: { [join(home, ".herdr-board")]: { hasTrustDialogAccepted: true } },
    });
    expect((await checkWorker(options()))[2]).toMatchObject({ ok: true });
    await claudeJson({
      projects: { [join(home, ".herdr-board")]: { hasTrustDialogAccepted: false } },
    });
    expect((await checkWorker(options()))[2]).toMatchObject({ ok: false });
  });
});

describe("trustWorktreeRoot", () => {
  test("adds the trust, keeps everything else, and changes nothing the second time", async () => {
    await claudeJson({ numStartups: 3, projects: { "/srv/x": { allowedTools: ["a"] } } });
    expect(await trustWorktreeRoot({ home, env: {} }, "~/.herdr-board/worktrees")).toBe(true);
    const config = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    expect(config.numStartups).toBe(3);
    expect(config.projects["/srv/x"]).toEqual({ allowedTools: ["a"] });
    expect(trustedFolder(config, join(home, ".herdr-board", "worktrees", "DASH-1"))).toBe(
      join(home, ".herdr-board", "worktrees"),
    );
    expect((await stat(join(home, ".claude.json"))).mode & 0o777).toBe(0o600);
    expect(await trustWorktreeRoot({ home, env: {} }, "~/.herdr-board/worktrees")).toBe(false);
  });

  test("creates ~/.claude.json when there is none; refuses one that isn't an object", async () => {
    expect(await trustWorktreeRoot({ home, env: {} }, "/srv/worktrees")).toBe(true);
    expect(
      trustedFolder(
        JSON.parse(await readFile(join(home, ".claude.json"), "utf8")),
        "/srv/worktrees",
      ),
    ).toBe("/srv/worktrees");
    await writeFile(join(home, ".claude.json"), "[1]");
    expect(trustWorktreeRoot({ home, env: {} }, "/other")).rejects.toThrow("isn't a JSON object");
  });
});

describe("board nodes check", () => {
  test("prints one line per finding, --json the findings; exits 1 with a problem", async () => {
    const bin = join(home, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    const out: string[] = [];
    const env = { PATH: bin };
    const code = await main(["nodes", "check", "--worktree-root", "/srv/wt"], {
      home,
      configDir: join(home, ".config", "herdr-board"),
      env,
      out: (t) => out.push(t),
      err: () => {},
    });
    expect(code).toBe(1);
    expect(out[0]).toBe(`ok: claude is ${join(bin, "claude")}`);
    expect(out[1]).toStartWith("problem: claude doesn't look logged in");

    const json: string[] = [];
    const trusted = await main(
      ["--json", "nodes", "check", "--worktree-root", "/srv/wt", "--trust", "--agent", "claude"],
      {
        home,
        configDir: join(home, ".config", "herdr-board"),
        env: { ...env, ANTHROPIC_API_KEY: "k" },
        out: (t) => json.push(t),
        err: () => {},
      },
    );
    expect(trusted).toBe(0);
    expect(JSON.parse(json.at(-1) as string).findings.every((f: { ok: boolean }) => f.ok)).toBe(
      true,
    );
  });
});
