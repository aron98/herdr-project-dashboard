/**
 * The board's GitHub App (§8.6) against a fake GitHub
 * (`test/fake-github`): the JWT, installation tokens for the engine's own
 * calls, a token for one push only (handed to the node's `git push` through
 * a one-shot credential helper and revoked afterwards), the `[github]` key
 * file, and the checks `board doctor` prints.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GitHubConfig, Project } from "@herdr-board/core";
import { appKeyPair, FakeGitHub } from "../../../../test/fake-github/github.ts";
import { FakeRuntime } from "../../../../test/fake-runtime/runtime.ts";
import { Topology } from "../../nodes/topology.ts";
import { removeDir, tempDir } from "../../store/test-support.test-helpers.ts";
import { GitHubApp, INSTALLATION_TTL_MS, TOKEN_RENEW_MS } from "./app.ts";
import { checkGitHubApp } from "./check.ts";
import { GitHubAppService } from "./credentials.ts";
import { CREDENTIAL_HELPER, PUSH_TOKEN_ENV, pushArgv, pushWithAppToken } from "./push.ts";
import { parseGitHubRepo } from "./remote.ts";

const APP_ID = 123456;
const keys = appKeyPair();
const other = appKeyPair();
const REPO = { owner: "example", name: "dash" };
const ALL = { contents: "write", pull_requests: "write", checks: "write", metadata: "read" };

let clock: Date;
let github: FakeGitHub;

function app(privateKey = keys.privateKey): GitHubApp {
  return new GitHubApp({
    appId: APP_ID,
    privateKey,
    apiUrl: github.url,
    fetch: github.fetch,
    now: () => clock,
  });
}

beforeEach(() => {
  clock = new Date("2026-12-16T10:00:00Z");
  github = new FakeGitHub({ appId: APP_ID, publicKey: keys.publicKey, now: () => clock });
  github.repo("example/dash");
});

describe("tokens (§8.6)", () => {
  test("the engine mints an installation token, reuses it, and renews it five minutes before it ends", async () => {
    github.install({ id: 7, account: "example", permissions: ALL });
    const board = app();
    const first = await board.token(REPO);
    expect(await board.token(REPO)).toBe(first);
    // The installation is looked up once per repository.
    expect(github.requests.filter((r) => r.path.endsWith("/installation"))).toHaveLength(1);
    expect(github.requests.filter((r) => r.path.endsWith("/access_tokens"))).toHaveLength(1);
    // Every App call carried a valid JWT.
    expect(github.requests.every((r) => r.auth === "jwt")).toBe(true);

    // Its API calls use it.
    const repo = await board.request<{ default_branch: string }>(
      REPO,
      "GET",
      "/repos/example/dash",
    );
    expect(repo.default_branch).toBe("main");
    expect(github.requests.at(-1)?.auth).toBe(`token:${first}`);

    clock = new Date(clock.getTime() + 3_600_000 - TOKEN_RENEW_MS - 1000);
    expect(await board.token(REPO)).toBe(first);
    clock = new Date(clock.getTime() + 2000);
    const renewed = await board.token(REPO);
    expect(renewed).not.toBe(first);
    expect(github.tokens.find((t) => t.token === renewed)?.repositories).toBeUndefined();
  });

  test("a key GitHub doesn't take is said plainly", async () => {
    github.install({ id: 7, account: "example", permissions: ALL });
    const wrong = app(other.privateKey);
    await expect(wrong.token(REPO)).rejects.toThrow(
      /GitHub refused the board's App .*check \[github\] app_id and that private_key_file is that App's current key/,
    );
    await expect(wrong.describe()).rejects.toThrow(/GitHub refused the board's App/);
    expect(await app().describe()).toEqual({ name: "Board App", slug: "board-app" });
  });

  test("an App that isn't installed on the repository is said plainly, and looked up again later", async () => {
    const board = app();
    await expect(board.token(REPO)).rejects.toThrow(
      "the board's GitHub App isn't installed on example/dash: install it there",
    );
    github.install({ id: 7, account: "example", permissions: ALL });
    expect(await board.token(REPO)).toStartWith("ghs_");
  });
});

describe("a push gets a token for that push only (§8.5, §8.6)", () => {
  const topology = Topology.fromConfig({
    nodes: { self: { roles: ["control"] }, "gpu-box": { roles: ["worker"], runtime: "gpu-box" } },
    default_node: "gpu-box",
  });
  const request = {
    repo: REPO,
    clone: "/home/dev/.herdr-board/repos/dash",
    refspec: "refs/heads/board/DASH-1:refs/heads/board/DASH-1",
  };

  function node(answer: { code?: number; stdout?: string; stderr?: string } = {}) {
    const runtime = new FakeRuntime({ topology }).onExec(() => answer);
    const exec = (argv: string[], options: object) => runtime.exec("gpu-box", argv, options);
    return { runtime, exec };
  }

  test("the token is in that git push's environment only, limited to the repository and Contents, and revoked after", async () => {
    github.install({ id: 7, account: "example", permissions: ALL });
    const board = app();
    // The engine's own token, held for its API calls, isn't the push's.
    const own = await board.token(REPO);
    const { runtime, exec } = node({ stdout: "Done\n" });

    const outcome = await pushWithAppToken(board, exec, request);
    expect(outcome.ok).toBe(true);

    const pushToken = github.tokens.at(-1);
    expect(pushToken?.token).not.toBe(own);
    expect(pushToken?.repositories).toEqual(["dash"]);
    expect(pushToken?.permissions).toEqual({ contents: "write" });
    expect(pushToken?.revoked).toBe(true);
    expect(github.tokens.find((t) => t.token === own)?.revoked).toBe(false);

    const calls = runtime.calls;
    expect(calls.map((c) => c.op)).toEqual(["exec"]);
    const push = runtime.callsOf("exec")[0];
    expect(push?.argv).toEqual([
      "git",
      "-c",
      "credential.helper=",
      "-c",
      `credential.helper=${CREDENTIAL_HELPER}`,
      "-c",
      "http.extraHeader=",
      "-c",
      "http.https://github.com/example/dash.git.extraHeader=",
      "-c",
      "url.https://github.com/example/dash.git.insteadOf=https://github.com/example/dash.git",
      "-c",
      "url.https://github.com/example/dash.git.pushInsteadOf=https://github.com/example/dash.git",
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.https.allow=always",
      "-c",
      "core.hooksPath=/dev/null",
      "-C",
      "/home/dev/.herdr-board/repos/dash",
      "push",
      "--porcelain",
      "https://github.com/example/dash.git",
      "refs/heads/board/DASH-1:refs/heads/board/DASH-1",
    ]);
    expect(push?.options.env).toEqual({
      [PUSH_TOKEN_ENV]: pushToken?.token as string,
      GIT_TERMINAL_PROMPT: "0",
    });
    // Never in an argument.
    expect(JSON.stringify(push?.argv)).not.toContain(pushToken?.token as string);
  });

  test("with Workflows write on the installation, the push's token has it too", async () => {
    github.install({ id: 7, account: "example", permissions: { ...ALL, workflows: "write" } });
    await pushWithAppToken(app(), node().exec, request);
    expect(github.tokens.at(-1)?.permissions).toEqual({ contents: "write", workflows: "write" });
  });

  test("a push that fails is revoked all the same, and its reason doesn't show the token", async () => {
    github.install({ id: 7, account: "example", permissions: ALL });
    const board = app();
    const { exec } = node({
      code: 1,
      stdout:
        "To https://github.com/example/dash.git\n!\trefs/heads/board/DASH-1:refs/heads/board/DASH-1\t[rejected] (stale info)\n",
      stderr: "error: failed to push some refs (ghs_fake1)\n",
    });
    const outcome = await pushWithAppToken(board, exec, {
      ...request,
      lease: { ref: "refs/heads/board/DASH-1", expected: "" },
    });
    expect(outcome).toEqual({
      ok: false,
      reason: "error: failed to push some refs (***)",
      refused: true,
      stale: true,
    });
    expect(github.liveTokens()).toEqual([]);
  });

  test("a missing Contents permission is reported plainly, and nothing runs on the node", async () => {
    github.install({
      id: 7,
      account: "example",
      permissions: { metadata: "read", pull_requests: "write" },
    });
    const { runtime, exec } = node();
    expect(await pushWithAppToken(app(), exec, request)).toEqual({
      ok: false,
      reason:
        "the board's GitHub App lacks Contents (read and write) on example/dash: give it in the App's settings (Permissions and events), then accept the new permissions on the installation",
      refused: false,
    });
    expect(runtime.calls).toEqual([]);
  });

  test("an installation removed and added again (a new id) is looked up again, not kept", async () => {
    github.install({ id: 7, account: "example", permissions: ALL });
    const board = app();
    expect((await pushWithAppToken(board, node().exec, request)).ok).toBe(true);

    // Removed and installed again, now with Workflows write: the push after
    // it, within the time an installation is kept, uses the new one.
    github.uninstall(7);
    github.install({ id: 8, account: "example", permissions: { ...ALL, workflows: "write" } });
    expect((await pushWithAppToken(board, node().exec, request)).ok).toBe(true);
    expect(github.tokens.at(-1)).toMatchObject({
      installation: 8,
      permissions: { contents: "write", workflows: "write" },
    });
    // The engine's own token follows it too.
    expect(await board.token(REPO)).toStartWith("ghs_");
    expect(github.tokens.at(-1)?.installation).toBe(8);

    // Removed for good: said plainly, not as a 404 while getting a token.
    github.uninstall(8);
    expect(await pushWithAppToken(board, node().exec, request)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("the board's GitHub App isn't installed on example/dash"),
    });
  });

  test("an installation is kept a short while only: a permission given later is used", async () => {
    const installation = github.install({ id: 7, account: "example", permissions: ALL });
    const board = app();
    await pushWithAppToken(board, node().exec, request);
    expect(github.tokens.at(-1)?.permissions).toEqual({ contents: "write" });
    installation.permissions = { ...ALL, workflows: "write" };
    clock = new Date(clock.getTime() + INSTALLATION_TTL_MS);
    await pushWithAppToken(board, node().exec, request);
    expect(github.tokens.at(-1)?.permissions).toEqual({ contents: "write", workflows: "write" });
  });

  test("the lease goes on the command line", () => {
    expect(
      pushArgv({ ...request, lease: { ref: "refs/heads/board/DASH-1", expected: "abc123" } }),
    ).toContain("--force-with-lease=refs/heads/board/DASH-1:abc123");
  });

  test("no hook runs for the push, so none can read the token", () => {
    const argv = pushArgv(request);
    const at = argv.indexOf("core.hooksPath=/dev/null");
    expect(at).toBeGreaterThan(0);
    expect(argv[at - 1]).toBe("-c");
    expect(at).toBeLessThan(argv.indexOf("push"));
  });

  test("git reads the token through the one-shot helper, and the helper stores nothing", async () => {
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: "/nonexistent",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      [PUSH_TOKEN_ENV]: "ghs_secret",
    };
    const git = (action: string, input: string) => {
      const proc = Bun.spawnSync(
        [
          "git",
          "-c",
          "credential.helper=",
          "-c",
          `credential.helper=${CREDENTIAL_HELPER}`,
          "credential",
          action,
        ],
        { env, stdin: new TextEncoder().encode(input) },
      );
      return { code: proc.exitCode, stdout: proc.stdout.toString() };
    };
    const filled = git("fill", "protocol=https\nhost=github.com\npath=example/dash.git\n\n");
    expect(filled.code).toBe(0);
    expect(filled.stdout).toContain("username=x-access-token\n");
    expect(filled.stdout).toContain("password=ghs_secret\n");
    const stored = git(
      "approve",
      "protocol=https\nhost=github.com\nusername=x-access-token\npassword=ghs_secret\n\n",
    );
    expect(stored).toEqual({ code: 0, stdout: "" });
    // Another host (an HTTPS rewrite) isn't given the token.
    const elsewhere = git("fill", "protocol=https\nhost=mirror.example\npath=dash.git\n\n");
    expect(elsewhere.stdout).not.toContain("ghs_secret");
  });

  describe("an http.extraHeader on the node is never sent with the push", () => {
    // GitHub's HTTPS can't be watched from here, so the push's own options
    // go to a local HTTP server standing in for the repository's address.
    let dir: string;
    let server: ReturnType<typeof Bun.serve>;
    let seen: Record<string, string>[];

    beforeEach(async () => {
      dir = await tempDir();
      seen = [];
      server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request) {
          seen.push(Object.fromEntries(request.headers));
          return new Response("not here", { status: 404 });
        },
      });
      const clone = join(dir, "clone");
      Bun.spawnSync(["git", "init", "-q", "-b", "board/DASH-1", clone]);
      Bun.spawnSync([
        "git",
        "-C",
        clone,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "x",
      ]);
    });
    afterEach(async () => {
      server.stop(true);
      await removeDir(dir);
    });

    /** The push's argv with GitHub's address swapped for the local one, and HTTP allowed for it. */
    async function pushTo(rules: string, argvFor: (argv: string[]) => string[] = (argv) => argv) {
      const local = `http://127.0.0.1:${server.port}/`;
      await writeFile(join(dir, ".gitconfig"), rules.replaceAll("https://github.com/", local));
      const argv = argvFor(pushArgv({ ...request, clone: join(dir, "clone") })).map((arg) =>
        arg
          .replaceAll("https://github.com/", local)
          .replace("protocol.https.allow=always", "protocol.http.allow=always"),
      );
      const proc = Bun.spawn(argv, {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: dir,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          [PUSH_TOKEN_ENV]: "ghs_secret",
        },
        stdout: "ignore",
        stderr: "ignore",
      });
      await proc.exited;
      expect(seen.length).toBeGreaterThan(0);
      return seen.flatMap((headers) =>
        Object.entries(headers)
          .filter(([name]) => name === "authorization" || name.startsWith("x-node"))
          .map(([name, value]) => `${name}: ${value}`),
      );
    }

    const RULES = [
      "[http]",
      "\textraHeader = X-Node-Plain: 1",
      '[http "https://github.com/"]',
      "\textraHeader = AUTHORIZATION: basic bm9kZTpzZWNyZXQ=",
      '[http "https://github.com/example/dash.git"]',
      "\textraHeader = X-Node-Exact: 1",
      "",
    ].join("\n");

    test("neither an unscoped one nor one scoped to github.com or to the whole address", async () => {
      expect(await pushTo(RULES)).toEqual([]);
    });

    test("without the reset for the whole address, git would have sent them", async () => {
      // The control: an unscoped reset alone clears nothing scoped to a URL.
      const sent = await pushTo(RULES, (argv) => {
        const at = argv.indexOf("http.https://github.com/example/dash.git.extraHeader=");
        expect(at).toBeGreaterThan(0);
        return [...argv.slice(0, at - 1), ...argv.slice(at + 1)];
      });
      expect(sent).toContain("authorization: basic bm9kZTpzZWNyZXQ=");
      expect(sent).toContain("x-node-exact: 1");
    });
  });

  describe("a url.<base>.insteadOf or pushInsteadOf on the node never sends the push elsewhere with the node's credentials", () => {
    let dir: string;
    let bare: string;
    let clone: string;

    beforeEach(async () => {
      dir = await tempDir();
      bare = join(dir, "bare.git");
      clone = join(dir, "clone");
      const git = (...argv: string[]) => {
        const proc = Bun.spawnSync(["git", ...argv], { env: gitEnv({}) });
        if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
      };
      git("init", "-q", "--bare", bare);
      git("init", "-q", "-b", "board/DASH-1", clone);
      git(
        "-C",
        clone,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "x",
      );
    });
    afterEach(async () => {
      await removeDir(dir);
    });

    /** The node's git, with `rules` as its user's git config; no network (a proxy that refuses). */
    function gitEnv(env: Record<string, string>): Record<string, string> {
      return {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: dir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        ...env,
      };
    }
    async function pushUnder(rules: string) {
      await writeFile(join(dir, ".gitconfig"), `[http]\n\tproxy = http://127.0.0.1:9\n${rules}`);
      github.install({ id: 7, account: "example", permissions: ALL });
      const ran: string[][] = [];
      const exec = async (argv: string[], options: { env?: Record<string, string> }) => {
        ran.push(argv);
        const proc = Bun.spawnSync(argv, { env: gitEnv(options.env ?? {}) });
        return {
          code: proc.exitCode,
          signal: null,
          stdout: proc.stdout.toString(),
          stderr: proc.stderr.toString(),
          timedOut: false,
          truncated: false,
          ms: 0,
        };
      };
      const outcome = await pushWithAppToken(app(), exec, { ...request, clone });
      const received = Bun.spawnSync(["git", "-C", bare, "for-each-ref"], { env: gitEnv({}) });
      return { outcome, received: received.stdout.toString(), ran };
    }

    test("a rewrite of a shorter prefix is outdone: the push stays on HTTPS to github.com", async () => {
      const { outcome, received } = await pushUnder(
        `[url "file://${bare}/"]\n\tinsteadOf = https://github.com/\n[url "git@github.com:"]\n\tpushInsteadOf = https://github.com/\n`,
      );
      expect(received).toBe("");
      // It tried github.com over HTTPS, through the test's refusing proxy.
      expect(outcome).toMatchObject({ ok: false, refused: false });
      expect(outcome.ok ? "" : outcome.reason).toContain(
        "unable to access 'https://github.com/example/dash.git/'",
      );
      expect(github.liveTokens()).toEqual([]);
    });

    test("a pushInsteadOf of the whole address, which git prefers to the engine's, fails the push, saying why", async () => {
      const { outcome, received } = await pushUnder(
        `[url "file://${bare}"]\n\tpushInsteadOf = https://github.com/example/dash.git\n`,
      );
      expect(received).toBe("");
      expect(outcome).toEqual({
        ok: false,
        refused: false,
        reason:
          "the node's git config rewrites https://github.com/example/dash.git to an address over file (url.<base>.insteadOf or pushInsteadOf), and the App's push goes over HTTPS to GitHub only, never with the node's own credentials: remove or narrow that rule on the node (fatal: transport 'file' not allowed)",
      });
      expect(github.liveTokens()).toEqual([]);
    });

    test("an insteadOf of the whole address to SSH is outdone too", async () => {
      const { outcome } = await pushUnder(
        `[url "git@github.com:example/dash.git"]\n\tinsteadOf = https://github.com/example/dash.git\n`,
      );
      expect(outcome.ok ? "" : outcome.reason).toContain(
        "unable to access 'https://github.com/example/dash.git/'",
      );
    });

    test("without the guard, git would have pushed to the rewritten address", async () => {
      // The control: the same rule, a plain push, lands in the bare repository.
      await writeFile(
        join(dir, ".gitconfig"),
        `[url "file://${bare}"]\n\tpushInsteadOf = https://github.com/example/dash.git\n`,
      );
      const proc = Bun.spawnSync(
        ["git", "-C", clone, "push", "-q", "https://github.com/example/dash.git", request.refspec],
        { env: gitEnv({}) },
      );
      expect(proc.exitCode).toBe(0);
      const received = Bun.spawnSync(["git", "-C", bare, "for-each-ref"], { env: gitEnv({}) });
      expect(received.stdout.toString()).toContain("refs/heads/board/DASH-1");
    });
  });
});

describe("[github] key file (§8.6, §12.1)", () => {
  let home: string;
  let config: GitHubConfig | undefined;
  const service = () =>
    new GitHubAppService({
      config: () => config,
      home,
      apiUrl: github.url,
      fetch: github.fetch,
      now: () => clock,
      checkMode: true,
    });

  beforeEach(async () => {
    home = await tempDir();
    await mkdir(join(home, ".config/herdr-board"), { recursive: true });
    config = { app_id: APP_ID, private_key_file: "~/.config/herdr-board/github-app.pem" };
  });
  afterEach(() => removeDir(home));

  test("without [github], nothing is configured and nothing is a problem", async () => {
    config = undefined;
    const apps = service();
    expect(await apps.state()).toEqual({ configured: false });
    expect(apps.problems()).toEqual([]);
  });

  test("a missing file, one others can read, and one that isn't a key are problems", async () => {
    const path = join(home, ".config/herdr-board/github-app.pem");
    const apps = service();
    expect(await apps.state()).toMatchObject({ configured: true, ok: false });
    expect(apps.problems()).toEqual([
      {
        forge: "github",
        message: `[github] private_key_file ${path} doesn't exist: put the App's private key there (mode 0600)`,
      },
    ]);

    await writeFile(path, keys.privateKey);
    await chmod(path, 0o644);
    expect(await apps.state()).toEqual({
      configured: true,
      ok: false,
      problem: `[github] private_key_file ${path} can be read by others than its owner (mode 0644): chmod 600 ${path}`,
    });

    await writeFile(path, "not a key\n");
    await chmod(path, 0o600);
    const state = await apps.state();
    expect(state.configured && !state.ok && state.problem).toStartWith(
      `[github] private_key_file ${path} isn't the App's RSA private key in PEM form`,
    );

    await writeFile(path, keys.privateKey);
    await chmod(path, 0o600);
    const fixed = await apps.state();
    expect(fixed.configured && fixed.ok).toBe(true);
    expect(apps.problems()).toEqual([]);
    // The same App, with its tokens, while nothing changes.
    expect(await apps.state()).toBe(fixed);
  });

  test("calls at the same time share one App", async () => {
    const path = join(home, ".config/herdr-board/github-app.pem");
    await writeFile(path, keys.privateKey);
    await chmod(path, 0o600);
    const apps = service();
    const [one, two] = await Promise.all([apps.state(), apps.state()]);
    expect(one.configured && one.ok).toBe(true);
    expect(two).toBe(one);
    expect(await apps.state()).toBe(one);
  });

  test("person_token_file is checked as the key is, and a problem with it doesn't stop the App", async () => {
    const key = join(home, ".config/herdr-board/github-app.pem");
    await writeFile(key, keys.privateKey);
    await chmod(key, 0o600);
    const path = join(home, ".config/herdr-board/github-person-token");
    config = {
      ...(config as GitHubConfig),
      person_token_file: "~/.config/herdr-board/github-person-token",
    };
    const apps = service();

    const missing = await apps.state();
    expect(missing.configured && missing.ok).toBe(true);
    expect(apps.problems()).toEqual([
      {
        forge: "github",
        message: `[github] person_token_file ${path} doesn't exist: put your token there (mode 0600)`,
      },
    ]);

    await writeFile(path, "github_pat_example\n");
    await chmod(path, 0o644);
    expect((await apps.state()).configured).toBe(true);
    expect(apps.problems()).toEqual([
      {
        forge: "github",
        message: `[github] person_token_file ${path} can be read by others than its owner (mode 0644): chmod 600 ${path}`,
      },
    ]);

    await chmod(path, 0o600);
    await apps.state();
    expect(apps.problems()).toEqual([]);
  });
});

describe("board doctor's check of the App (§8.6)", () => {
  let home: string;
  let configured = true;

  function project(slug: string, repo: string, extra: Partial<Project> = {}): Project {
    return {
      slug,
      name: slug,
      key_prefix: slug.toUpperCase(),
      repo,
      integrate: { mode: "pr" },
      workflow: { states: [], transitions: [] },
      ...extra,
    } as unknown as Project;
  }

  async function check(projects: Project[], extra: Partial<GitHubConfig> = {}) {
    const apps = new GitHubAppService({
      config: () =>
        configured
          ? { app_id: APP_ID, private_key_file: join(home, "github-app.pem"), ...extra }
          : undefined,
      home,
      apiUrl: github.url,
      fetch: github.fetch,
      now: () => clock,
    });
    return checkGitHubApp(apps, projects);
  }

  beforeEach(async () => {
    configured = true;
    home = await tempDir();
    await writeFile(join(home, "github-app.pem"), keys.privateKey, { mode: 0o600 });
  });
  afterEach(() => removeDir(home));

  test("an App installed with every permission, on a guarded base branch, passes", async () => {
    github.install({
      id: 7,
      account: "example",
      permissions: { ...ALL, actions: "read", workflows: "write" },
    });
    github.repo("example/dash", { rules: { main: [{ type: "pull_request" }] } });
    const checks = await check([
      project("dash", "git@github.com:example/dash.git"),
      project("lab", "/srv/git/lab"),
    ]);
    expect(checks).toEqual([
      {
        level: "ok",
        message:
          "the board's GitHub App board-app (ID 123456): its private key reads and GitHub takes it",
      },
      {
        level: "ok",
        message:
          "example/dash (dash): the board's GitHub App is installed with the permissions it needs",
        projects: ["dash"],
      },
    ]);
  });

  test("a linked project needs Issues on its sync repository, and Projects for status = project (§14.1)", async () => {
    github.install({ id: 7, account: "example", permissions: { ...ALL, issues: "read" } });
    github.repo("example/dash", { rules: { main: [{ type: "pull_request" }] } });
    const linked = project("dash", "git@github.com:example/dash.git", {
      sync: { status: "project", project: "https://github.com/orgs/example/projects/1" },
    });
    const sync = (await check([linked])).filter((c) => c.message.includes("issue sync"));
    expect(sync).toEqual([
      {
        level: "problem",
        message:
          "example/dash (dash, issue sync): the board's GitHub App lacks Issues (read and write), Projects (read and write): give them in the App's settings (Permissions and events), then accept the new permissions on the installation (example)",
        projects: ["dash"],
      },
    ]);
    github.uninstall(7);
    github.install({ id: 8, account: "example", permissions: { ...ALL, issues: "write" } });
    const fine = project("dash", "git@github.com:example/dash.git", { sync: {} });
    expect((await check([fine])).filter((c) => c.message.includes("issue sync"))).toEqual([
      {
        level: "ok",
        message:
          "example/dash (dash, issue sync): the board's GitHub App has what the issue sync needs",
        projects: ["dash"],
      },
    ]);
    configured = false;
    expect(await check([fine])).toEqual([
      {
        level: "warning",
        message:
          "[github] isn't set, so dash close tickets without a pull request: set up the board's GitHub App (docs/github-app.md)",
        projects: ["dash"],
      },
      {
        level: "problem",
        message:
          "[github] isn't set, so the issue sync of dash can't work: set up the board's GitHub App (docs/github-app.md)",
        projects: ["dash"],
      },
    ]);
  });

  test("a missing permission is a problem naming it; optional ones are warnings saying what is lost", async () => {
    github.install({
      id: 7,
      account: "example",
      permissions: { contents: "write", checks: "write", metadata: "read" },
    });
    const checks = await check([project("dash", "https://github.com/example/dash.git")]);
    expect(checks.filter((c) => c.level !== "ok").map((c) => [c.level, c.message])).toEqual([
      [
        "problem",
        "example/dash (dash): the board's GitHub App lacks Pull requests (read and write): give it in the App's settings (Permissions and events), then accept the new permissions on the installation (example)",
      ],
      [
        "warning",
        "example/dash (dash): the App has no Actions (read): job logs in fix requests; without it, a failing check's output and link only",
      ],
      [
        "warning",
        "example/dash (dash): the App has no Workflows (read and write): pushing changes to .github/workflows; without it, such a push is refused",
      ],
    ]);
  });

  test("an App not installed on a repository is a problem for a project that pushes, a warning otherwise", async () => {
    const pushing = await check([project("dash", "git@github.com:example/dash.git")]);
    expect(pushing.at(-1)).toMatchObject({
      level: "problem",
      message: expect.stringContaining(
        "example/dash (dash): the board's GitHub App isn't installed on example/dash",
      ),
    });
    const merging = await check([
      project("dash", "git@github.com:example/dash.git", { integrate: { mode: "merge" } }),
    ]);
    expect(merging.at(-1)?.level).toBe("warning");
  });

  test("each check asks GitHub again: it sees a permission given, an uninstall and a new installation", async () => {
    const installation = github.install({
      id: 7,
      account: "example",
      permissions: { contents: "write", checks: "write", metadata: "read" },
    });
    github.repo("example/dash", { rules: { main: [{ type: "pull_request" }] } });
    // One engine, as `POST /v1/forges/check` runs it again and again.
    const apps = new GitHubAppService({
      config: () => ({ app_id: APP_ID, private_key_file: join(home, "github-app.pem") }),
      home,
      apiUrl: github.url,
      fetch: github.fetch,
      now: () => clock,
    });
    const projects = [project("dash", "git@github.com:example/dash.git")];
    const problems = async () =>
      (await checkGitHubApp(apps, projects)).filter((c) => c.level === "problem");

    expect((await problems()).map((c) => c.message)).toEqual([
      expect.stringContaining("lacks Pull requests (read and write)"),
    ]);
    // The person gives the permission and accepts it: the next check says so.
    installation.permissions = { ...ALL };
    expect(await problems()).toEqual([]);
    // They remove the App.
    github.uninstall(7);
    expect((await problems()).map((c) => c.message)).toEqual([
      expect.stringContaining("the board's GitHub App isn't installed on example/dash"),
    ]);
    // And install it again: a new installation.
    github.install({ id: 8, account: "example", permissions: ALL });
    expect(await problems()).toEqual([]);
  });

  test("a base branch without a rule against direct pushes, and no auto-merge, are warnings", async () => {
    github.install({
      id: 7,
      account: "example",
      permissions: { ...ALL, actions: "read", workflows: "write" },
    });
    github.repo("example/dash", { allow_auto_merge: false });
    const checks = await check([project("dash", "git@github.com:example/dash.git")]);
    expect(checks.filter((c) => c.level === "warning").map((c) => c.message)).toEqual([
      "example/dash (dash): the repository doesn't allow auto-merge, so the engine merges once checks pass: allow it in the repository's settings (General, Pull Requests)",
      "example/dash (dash): its base branch main has no rule against direct pushes: an agent without a sandbox could push there with a push's token (§8.6); add a ruleset or branch protection that requires a pull request",
    ]);
    // A ruleset that requires a pull request counts.
    github.repo("example/dash", { rules: { main: [{ type: "pull_request" }] } });
    expect(
      (await check([project("dash", "git@github.com:example/dash.git")])).map((c) => c.level),
    ).toEqual(["ok", "ok"]);
  });

  test("a merge project with push_base needs the App as a pr project does (§8.5)", async () => {
    const url = "git@github.com:example/dash.git";
    const pushing = project("dash", url, { integrate: { mode: "merge", push_base: true } });
    expect((await check([pushing])).at(-1)).toMatchObject({
      level: "problem",
      message: expect.stringContaining("isn't installed on example/dash"),
    });
    const installation = github.install({
      id: 7,
      account: "example",
      permissions: { ...ALL, contents: "read", actions: "read", workflows: "write" },
    });
    // No auto-merge is no matter: it opens no pull request.
    github.repo("example/dash", { allow_auto_merge: false });
    expect((await check([pushing])).at(-1)).toMatchObject({
      level: "problem",
      message: expect.stringContaining("lacks Contents (read and write)"),
    });
    installation.permissions = { ...installation.permissions, contents: "write" };
    expect((await check([pushing])).filter((c) => c.level !== "ok")).toEqual([
      {
        level: "warning",
        message:
          'example/dash (dash): its base branch main has no rule against direct pushes: an agent without a sandbox could push there with a push\'s token (§8.6); the board pushes there itself (push_base), so use sandbox = "omac", or mode = "pr" with a rule that requires a pull request',
        projects: ["dash"],
      },
    ]);
    // `push_base` says nothing in the other modes, nor off GitHub.
    const unused = project("dash", url, { integrate: { mode: "none", push_base: true } });
    expect((await check([unused])).map((c) => c.level)).toEqual(["ok", "ok"]);

    configured = false;
    expect(
      await check([
        pushing,
        project("web", "git@github.com:example/web.git"),
        project("lab", "/srv/git/lab", { integrate: { mode: "merge", push_base: true } }),
      ]),
    ).toEqual([
      {
        level: "warning",
        message:
          "[github] isn't set, so web close tickets without a pull request: set up the board's GitHub App (docs/github-app.md)",
        projects: ["web"],
      },
      {
        level: "problem",
        message:
          "[github] isn't set, so the approved tickets of dash can't be pushed to the base branch (push_base): set up the board's GitHub App (docs/github-app.md)",
        projects: ["dash"],
      },
    ]);
  });

  test("branch protection counts only when it keeps direct pushes off, and isn't guessed when unreadable", async () => {
    github.install({
      id: 7,
      account: "example",
      permissions: { ...ALL, actions: "read", workflows: "write" },
    });
    const levels = async () =>
      (await check([project("dash", "git@github.com:example/dash.git")])).map((c) => c.level);
    const guard = (protection: Record<string, unknown>) =>
      github.repo("example/dash", {
        protectedBranches: ["main"],
        protection: { main: protection },
      });

    // Required reviews, push restrictions or a lock keep direct pushes off.
    guard({ required_pull_request_reviews: { required_approving_review_count: 1 } });
    expect(await levels()).toEqual(["ok", "ok"]);
    guard({ restrictions: { users: [], teams: [], apps: [] } });
    expect(await levels()).toEqual(["ok", "ok"]);
    guard({ lock_branch: { enabled: true } });
    expect(await levels()).toEqual(["ok", "ok"]);

    // Protection that only blocks force pushes and deletion, or only
    // requires checks, doesn't.
    guard({
      allow_force_pushes: { enabled: false },
      allow_deletions: { enabled: false },
      required_status_checks: { strict: true, contexts: ["ci"] },
      lock_branch: { enabled: false },
    });
    expect(await levels()).toEqual(["ok", "ok", "warning"]);

    // Protection the App can't read (no Administration): no warning, and
    // not counted as a rule either.
    github.repo("example/dash", { protectedBranches: ["main"] });
    expect(await levels()).toEqual(["ok", "ok"]);
  });

  test("a key file it can't use is a problem; without [github], projects that push are told to set it up", async () => {
    await chmod(join(home, "github-app.pem"), 0o640);
    const checks = await check([project("dash", "git@github.com:example/dash.git")]);
    expect(checks).toEqual([
      {
        level: "problem",
        message: expect.stringContaining("can be read by others than its owner (mode 0640)"),
        projects: ["dash"],
      },
    ]);
    configured = false;
    expect(await check([project("dash", "git@github.com:example/dash.git")])).toEqual([
      {
        level: "warning",
        message:
          "[github] isn't set, so dash close tickets without a pull request: set up the board's GitHub App (docs/github-app.md)",
        projects: ["dash"],
      },
    ]);
    expect(
      await check([
        project("dash", "git@github.com:example/dash.git", { integrate: { mode: "merge" } }),
      ]),
    ).toEqual([]);
  });

  test("a person_token_file it can't use is a problem, after the App's own checks", async () => {
    github.install({
      id: 7,
      account: "example",
      permissions: { ...ALL, actions: "read", workflows: "write" },
    });
    github.repo("example/dash", { rules: { main: [{ type: "pull_request" }] } });
    const path = join(home, "github-person-token");
    const checks = await check([project("dash", "git@github.com:example/dash.git")], {
      person_token_file: path,
    });
    expect(checks.map((c) => c.level)).toEqual(["ok", "ok", "problem"]);
    expect(checks.at(-1)).toEqual({
      level: "problem",
      message: `[github] person_token_file ${path} doesn't exist: put your token there (mode 0600)`,
    });
  });
});

test("GitHub repositories from remote URLs", () => {
  expect(parseGitHubRepo("git@github.com:example/dash.git")).toEqual(REPO);
  expect(parseGitHubRepo("https://github.com/example/dash.git\n")).toEqual(REPO);
  expect(parseGitHubRepo("ssh://git@github.com/example/dash")).toEqual(REPO);
  expect(parseGitHubRepo("https://github.com/example/my.repo")).toEqual({
    owner: "example",
    name: "my.repo",
  });
  expect(parseGitHubRepo("git@gitlab.com:example/dash.git")).toBeUndefined();
  expect(parseGitHubRepo("https://github.com/example")).toBeUndefined();
  expect(parseGitHubRepo("/srv/git/dash")).toBeUndefined();
});
