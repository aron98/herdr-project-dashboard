/**
 * The Bitbucket adapter (§8.6), each step with the very command a node runs
 * (a shell and curl) against the fake Bitbucket: what it does, what a lost
 * or unclear answer makes of it, and that the token stays on the node.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig } from "@herdr-board/core";
import {
  ACCOUNT,
  FakeBitbucket,
  type FakeBitbucketPull,
  refusal,
} from "../../../../test/fake-bitbucket/bitbucket.ts";
import { FakeRuntime } from "../../../../test/fake-runtime/runtime.ts";
import { Topology } from "../../nodes/topology.ts";
import { type ExecResult, RuntimeError } from "../../runtime/types.ts";
import { removeDir, tempDir } from "../../store/test-support.test-helpers.ts";
import { ForgeError, ForgeUnreachable } from "../types.ts";
import { callFromNode, capableNodes, forgeNode, parseAnswer } from "./node.ts";
import { BitbucketPulls } from "./pulls.ts";
import { bitbucketRepoName, parseBitbucketRepo } from "./remote.ts";

const TOKEN = "BBDC-MDAwMDAw+secret/0123==";
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const MERGE_CHECK = "com.atlassian.bitbucket.server.bitbucket-build.requiredBuildsMergeCheck";

let home: string;
let bitbucket: FakeBitbucket;
let runtime: FakeRuntime;
let heads: Record<string, string>;
let clock: Date;
/** The node goes away after it has run the next call this matches: the answer is lost. */
let lose: ((method: string, url: string) => boolean) | undefined;
let env: Record<string, string>;

async function run(argv: string[], extra: Record<string, string> = {}): Promise<ExecResult> {
  const proc = Bun.spawn(argv, {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, ...env, ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, signal: null, stdout, stderr, timedOut: false, truncated: false, ms: 1 };
}

function pulls(tokenFile = "~/bitbucket-token"): BitbucketPulls {
  return new BitbucketPulls(
    (request) => callFromNode(runtime, "laptop", { ...request, tokenFile }),
    { url: bitbucket.url, tokenFile, project: "DASH", slug: "dash" },
    () => clock,
  );
}

const open = (over: Partial<Parameters<BitbucketPulls["open"]>[0]> = {}) =>
  pulls().open({
    head: "board/DASH-1",
    base: "main",
    title: "DASH-1: Say hello",
    body: "Greet the reader.",
    draft: true,
    ...over,
  });

/** The error `work` fails with; fails the test when it doesn't. */
async function failure(work: Promise<unknown>): Promise<ForgeError> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeError);
    return error as ForgeError;
  }
  throw new Error("it didn't fail");
}

const TOPOLOGY: GlobalConfig = {
  nodes: { self: { roles: ["control"] }, laptop: { roles: ["worker"] } },
};

beforeEach(async () => {
  home = await realpath(await tempDir());
  clock = new Date("2026-12-01T12:00:00Z");
  heads = { main: "c".repeat(40), "board/DASH-1": HEAD };
  lose = undefined;
  env = {};
  await writeFile(join(home, "bitbucket-token"), `${TOKEN}\n`, { mode: 0o600 });
  bitbucket = new FakeBitbucket({
    token: TOKEN,
    project: "DASH",
    slug: "dash",
    now: () => clock,
    headOf: (branch) => heads[branch],
    diffOf: () => ({ "src/hello.ts": { 1: "CONTEXT", 2: "ADDED" } }),
  });
  runtime = new FakeRuntime({ topology: Topology.fromConfig(TOPOLOGY) }).onExec(
    async (_node, argv, options) => {
      const result = await run(argv, options.env);
      if (lose?.(argv.at(-2) as string, argv.at(-1) as string)) {
        lose = undefined;
        throw new RuntimeError("unavailable", "the machine laptop went away");
      }
      return result;
    },
  );
});

afterEach(async () => {
  await bitbucket.stop();
  await removeDir(home);
});

describe("a repository's address", () => {
  const global = {
    bitbucket: {
      company: {
        url: "https://bitbucket.example.com/git/",
        ssh_host: "ssh.example.com",
        token_file: "~/t",
      },
      other: { url: "https://code.example.com", token_file: "~/u" },
    },
  };
  test.each([
    ["https://bitbucket.example.com/git/scm/dash/web-app.git", "DASH/web-app"],
    ["https://jo@bitbucket.example.com/git/scm/dash/web-app", "DASH/web-app"],
    ["ssh://git@ssh.example.com:7999/dash/web-app.git", "DASH/web-app"],
    ["git@code.example.com:dash/web.app.git", "DASH/web.app"],
    ["ssh://git@code.example.com:7999/~jo/web.git", "~jo/web"],
  ])("%s is %s", (remote, name) => {
    const repo = parseBitbucketRepo(remote, global);
    expect(repo && bitbucketRepoName(repo)).toBe(name);
  });
  test.each([
    "https://bitbucket.example.com/scm/dash/web.git",
    "ssh://git@bitbucket.example.com:7999/dash/web.git",
    "https://bitbucket.org/example/web.git",
    "git@github.com:example/web.git",
    "https://code.example.com.evil.example/scm/dash/web.git",
    "https://code.example.com/scm/dash/../web.git",
  ])("%s isn't on one", (remote) => {
    expect(parseBitbucketRepo(remote, global)).toBeUndefined();
  });
});

describe("the node that makes the calls", () => {
  const global: GlobalConfig = {
    default_node: "gpu-box",
    nodes: {
      self: { roles: ["control"], capabilities: ["bitbucket:company"] },
      "gpu-box": { roles: ["worker"] },
      laptop: { roles: ["worker"], capabilities: ["bitbucket:company", "mail"] },
      server: { roles: ["worker"], capabilities: ["bitbucket:company"] },
    },
  };
  const needs = { placement: { requires: ["bitbucket:company"] } };
  const names = (project: Parameters<typeof capableNodes>[0]) =>
    capableNodes(project, global).map((n) => n.name);

  test("has what the project requires; its default node comes first", () => {
    expect(names(needs)).toEqual(["laptop", "server"]);
    expect(names({ ...needs, default_node: "server" })).toEqual(["server", "laptop"]);
    expect(names({})).toEqual(["gpu-box"]);
  });

  test("is one that is connected, and without one the call waits", async () => {
    const fake = new FakeRuntime({ topology: Topology.fromConfig(global) });
    expect(await forgeNode(fake, needs, global)).toBe("laptop");
    fake.machine("laptop", "unreachable");
    expect(await forgeNode(fake, needs, global)).toBe("server");
    fake.machine("server", "unreachable");
    const error = await failure(forgeNode(fake, needs, global));
    expect(error).toBeInstanceOf(ForgeUnreachable);
    expect(error.message).toContain("waits for one of laptop and server");
    const none = await failure(
      forgeNode(fake, { placement: { requires: ["company-vpn"] } }, global),
    );
    expect(none.message).toBe("waits for a worker with company-vpn: no node of the config has it");
  });
});

describe("the token", () => {
  test("is in no command line or environment the engine gives, and in no answer", async () => {
    await open();
    await pulls().comment(1, "Hello", "DASH-1 approve 1");
    const calls = JSON.stringify(runtime.calls);
    expect(calls).toContain("~/bitbucket-token");
    expect(calls).not.toContain(TOKEN);
    expect(calls).not.toContain("secret");
  });

  test("isn't in curl's command line, nor in its environment, on the node", async () => {
    const bin = join(home, "bin");
    await run(["mkdir", bin]);
    const seen = join(home, "seen");
    await writeFile(
      join(bin, "curl"),
      `#!/bin/sh\n{ printf '%s\\n' "$@"; env; } > ${seen}\nprintf 'HTTP/1.1 200 OK\\r\\n\\r\\n{"displayId":"main"}'\n`,
      { mode: 0o755 },
    );
    env = { PATH: `${bin}:${process.env.PATH}` };
    expect(await pulls().defaultBranch()).toBe("main");
    const text = await Bun.file(seen).text();
    expect(text).toContain("/dev/fd/3");
    expect(text).not.toContain("secret");
  });

  test("that an answer echoes stays on the node", async () => {
    bitbucket.intercept = (_method, _path, headers) =>
      Response.json(
        { errors: [{ message: `bad ${headers.get("authorization")}` }] },
        { status: 502 },
      );
    const error = await failure(pulls().get(1));
    expect(error.message).toContain("contained the token");
    expect(error.message).not.toContain("secret");
    expect(error.status).toBe(0);
  });

  test("isn't sent along a redirect", async () => {
    bitbucket.intercept = (_method, path) =>
      path.startsWith("/rest/")
        ? new Response(null, { status: 302, headers: { Location: `${bitbucket.url}/login` } })
        : undefined;
    expect((await failure(pulls().get(1))).status).toBe(0);
    expect(bitbucket.requests).toHaveLength(1);
  });

  test.each([
    ["missing", () => rm(join(home, "bitbucket-token")), "doesn't exist"],
    ["readable by others", () => chmod(join(home, "bitbucket-token"), 0o644), "chmod 600"],
    ["empty", () => writeFile(join(home, "bitbucket-token"), ""), "is empty"],
    [
      "not a token",
      () => writeFile(join(home, "bitbucket-token"), 'x"\nurl = "http://evil.example'),
      "doesn't hold",
    ],
  ])("whose file is %s fails the call and says so", async (_name, change, said) => {
    await change();
    const error = await failure(pulls().get(1));
    expect(error).not.toBeInstanceOf(ForgeUnreachable);
    expect(error.message).toContain(said);
    expect(error.message).toContain("laptop");
    expect(bitbucket.requests).toHaveLength(0);
  });

  test("Bitbucket refuses is an error that names its file", async () => {
    await writeFile(join(home, "bitbucket-token"), "another", { mode: 0o600 });
    const error = await failure(pulls().get(1));
    expect(error.status).toBe(401);
    expect(error.message).toContain("~/bitbucket-token");
    expect(error.message).not.toContain("another");
  });
});

describe("no clear answer", () => {
  test("from a node that is away, or without a way to Bitbucket, is a wait", async () => {
    runtime.machine("laptop", "unreachable");
    expect(await failure(pulls().get(1))).toBeInstanceOf(ForgeUnreachable);
    runtime.machine("laptop", "connected");
    await bitbucket.stop();
    const error = await failure(pulls().get(1));
    expect(error).toBeInstanceOf(ForgeUnreachable);
    expect(error.message).toContain("is its VPN up?");
    expect(error.status).toBe(0);
  });

  test.each([
    ["a login page with status 200", () => new Response("<html>Sign in</html>")],
    ["an empty answer", () => new Response("")],
    ["another JSON object", () => Response.json({ hello: "world" })],
    ["a list", () => Response.json([])],
    ["a proxy's 404", () => new Response("<html>Not found</html>", { status: 404 })],
    ["a proxy's 409", () => new Response("no", { status: 409 })],
  ])("%s is an error without a status, for every step", async (_name, answer) => {
    await open();
    bitbucket.intercept = answer;
    const it = pulls();
    const steps: (() => Promise<unknown>)[] = [
      () => it.defaultBranch(),
      () => it.findByHead("board/DASH-1"),
      () => it.get(1),
      () => open(),
      () => it.update(1, { title: "Other" }),
      () => it.update(1, { state: "closed" }),
      () => it.comment(1, "Hello", "DASH-1 approve 1"),
      () => it.markReady("1"),
      () => it.diffLines(1),
      () => it.review(1, { commit: HEAD, body: "Fine", event: "COMMENT", comments: [] }, "k"),
      () => it.merge({ number: 1, head: HEAD }, "squash"),
      () => it.checks("1"),
    ];
    for (const step of steps) expect((await failure(step())).status).toBe(0);
    const { pulls: read, error } = await it.poll(["1"]);
    expect(read).toEqual([]);
    expect(error).toBeInstanceOf(ForgeError);
  });

  test("an answer cut short isn't taken for a whole one", async () => {
    await open();
    runtime.onExec(async (_node, argv, options) => ({
      ...(await run(argv, options.env)),
      truncated: true,
    }));
    expect((await failure(pulls().get(1))).status).toBe(0);
    runtime.onExec(async () => ({ code: null, timedOut: true, stdout: "HTTP/1.1 200 OK\n\n{}" }));
    expect(await failure(pulls().get(1))).toBeInstanceOf(ForgeUnreachable);
  });

  test("a 5xx keeps its status, and a rate limit says until when", async () => {
    bitbucket.intercept = () => refusal(503, "ServerException", "starting");
    expect((await failure(pulls().get(1))).status).toBe(503);
    bitbucket.intercept = () => new Response("", { status: 429, headers: { "Retry-After": "90" } });
    expect((await failure(pulls().get(1))).waitUntil).toEqual(new Date("2026-12-01T12:01:30Z"));
  });

  test("curl's output is read past interim answers", () => {
    expect(parseAnswer("HTTP/1.1 100 Continue\r\n\r\nHTTP/2 201 \r\nA: b\r\n\r\n{}")).toMatchObject(
      {
        status: 201,
        text: "{}",
      },
    );
    expect(parseAnswer("HTTP/1.1 204 No Content\r\nA: b\r\n\r")).toMatchObject({ status: 204 });
    expect(parseAnswer("{}")).toBeUndefined();
  });
});

describe("opening", () => {
  test("makes a draft, or an ordinary one where there are none", async () => {
    expect(await open()).toEqual({
      number: 1,
      id: "1",
      url: "https://bitbucket.example.com/projects/DASH/repos/dash/pull-requests/1",
      state: "open",
      draft: true,
      merged_at: null,
      closed_at: null,
      head: HEAD,
      auto_merge: false,
      base: "main",
      base_sha: "c".repeat(40),
    });
    await pulls().markReady("1");
    expect(bitbucket.pull().draft).toBe(false);
    bitbucket.pulls.length = 0;
    bitbucket.drafts = false;
    expect((await open()).draft).toBe(false);
    const writes = bitbucket.writes().length;
    await pulls().markReady("1");
    expect(bitbucket.writes()).toHaveLength(writes);
  });

  test("whose answer is lost finds its pull request the next time", async () => {
    lose = (method) => method === "POST";
    expect(await failure(open())).toBeInstanceOf(ForgeUnreachable);
    expect(bitbucket.pulls).toHaveLength(1);
    expect((await open({ title: "DASH-1: Say hi" })).number).toBe(1);
    expect(bitbucket.pulls).toHaveLength(1);
    expect(bitbucket.pull().title).toBe("DASH-1: Say hi");
    expect((await pulls().findByHead("board/DASH-1"))?.number).toBe(1);
    expect(await pulls().findByHead("board/DASH-2")).toBeUndefined();
  });

  test("refused for another reason stays refused", async () => {
    bitbucket.intercept = (method) =>
      method === "POST"
        ? refusal(409, "pull.EmptyPullRequestException", "main is already up-to-date")
        : undefined;
    const error = await failure(open());
    expect(error.status).toBe(409);
    expect(error.message).toContain("already up-to-date");
  });
});

describe("updating", () => {
  test("keeps the reviewers, and is made once more when the version moved on", async () => {
    await open();
    bitbucket.pull().reviewers = [{ user: { name: "jo" } }];
    let first = true;
    bitbucket.intercept = (method) => {
      if (method === "PUT" && first) {
        first = false;
        bitbucket.pull().version += 1;
      }
      return undefined;
    };
    await pulls().update(1, { title: "New", body: "x".repeat(40_000) });
    expect(bitbucket.pull()).toMatchObject({
      title: "New",
      draft: true,
      reviewers: [{ user: { name: "jo" } }],
    });
    expect(bitbucket.pull().description.length).toBeLessThanOrEqual(32_768);
  });

  test("declines and reopens; one already so, or whose answer is lost, is fine", async () => {
    await open();
    lose = (method) => method === "POST";
    await failure(pulls().update(1, { state: "closed" }));
    expect(await pulls().update(1, { state: "closed" })).toMatchObject({
      state: "closed",
      closed_at: "2026-12-01T12:00:00.000Z",
    });
    lose = (method) => method === "POST";
    await failure(pulls().update(1, { state: "open", title: "Again" }));
    expect(await pulls().update(1, { state: "open", title: "Again" })).toMatchObject({
      state: "open",
    });
    bitbucket.end(1, "MERGED");
    expect((await pulls().update(1, { state: "closed" })).state).toBe("merged");
  });

  test("isn't taken for done when Bitbucket's answer says otherwise", async () => {
    await open();
    const unchanged = await Bun.fetch(
      `${bitbucket.url}/rest/api/latest/projects/DASH/repos/dash/pull-requests/1`,
      { headers: { Authorization: `Bearer ${TOKEN}` } },
    ).then((r) => r.text());
    bitbucket.intercept = (method) =>
      method === "GET" ? undefined : new Response(unchanged, { status: 200 });
    expect((await failure(pulls().update(1, { state: "closed" }))).status).toBe(0);
    expect((await failure(pulls().markReady("1"))).status).toBe(0);
    expect((await failure(pulls().merge({ number: 1, head: HEAD }, "squash"))).status).toBe(0);
  });

  test("one it can't reopen is a 422; a version that moved isn't", async () => {
    await open();
    bitbucket.end(1, "DECLINED");
    delete heads["board/DASH-1"];
    expect((await failure(pulls().update(1, { state: "open" }))).status).toBe(422);
    bitbucket.intercept = (method) =>
      method === "POST"
        ? refusal(409, "pull.PullRequestOutOfDateException", "out of date")
        : undefined;
    expect((await failure(pulls().update(1, { state: "open" }))).status).toBe(409);
  });
});

describe("a review", () => {
  const review = {
    commit: HEAD,
    body: "**Agent review: reject** (round 1)",
    event: "COMMENT" as const,
    comments: [
      { path: "src/hello.ts", line: 1, body: "one" },
      { path: "src/hello.ts", line: 2, body: "two" },
    ],
  };
  const texts = (pull: FakeBitbucketPull = bitbucket.pull()) =>
    pull.comments.map((c) => c.text.split("\n")[0]);

  test("is a comment for each finding, on its line, and one for the body", async () => {
    await open();
    expect(await pulls().diffLines(1)).toEqual(new Map([["src/hello.ts", new Set([1, 2])]]));
    await pulls().review(1, review, "DASH-1 review 1");
    expect(bitbucket.pull().comments).toEqual([
      expect.objectContaining({
        text: "one\n\nherdr-board: DASH-1 review 1, finding 1",
        anchor: expect.objectContaining({ line: 1, lineType: "CONTEXT", fileType: "TO" }),
      }),
      expect.objectContaining({ anchor: expect.objectContaining({ line: 2, lineType: "ADDED" }) }),
      expect.objectContaining({ text: `${review.body}\n\nherdr-board: DASH-1 review 1` }),
    ]);
  });

  test.each([1, 2, 3])("whose answer number %i is lost is posted once in all", async (lost) => {
    await open();
    bitbucket.pageSize = 1;
    let posts = 0;
    lose = (method) => {
      if (method === "POST") posts += 1;
      return posts === lost;
    };
    expect(await failure(pulls().review(1, review, "DASH-1 review 1"))).toBeInstanceOf(
      ForgeUnreachable,
    );
    // Its address is its body's comment, also when that was there already.
    const address = await pulls().review(1, review, "DASH-1 review 1");
    expect(await pulls().review(1, review, "DASH-1 review 1")).toBe(address);
    expect(texts()).toEqual(["one", "two", review.body]);
    const pull = await pulls().get(1);
    expect(address).toBe(`${pull.url}/overview?commentId=${bitbucket.pull().comments.at(-1)?.id}`);
    // Another round says the same again.
    await pulls().review(1, review, "DASH-1 review 2");
    expect(texts()).toHaveLength(6);
  });

  test.each([true, false])(
    "that someone else copied isn't the board's (account named: %p)",
    async (named) => {
      bitbucket.namesAccount = named;
      await open();
      const forged = (author: string) => ({
        id: 90,
        text: "Look at this:\n\nherdr-board: DASH-1 review 1",
        author,
      });
      bitbucket.pull().comments.push(forged("jo"));
      await pulls().review(1, review, "DASH-1 review 1");
      expect(texts()).toEqual(["Look at this:", "one", "two", review.body]);
      // The board's own still count, however the name is written.
      bitbucket.pull().comments = [forged(ACCOUNT.toUpperCase())];
      await pulls().review(1, review, "DASH-1 review 1");
      expect(texts()).toHaveLength(1);
    },
  );

  test("is known again on a pull request someone else opened", async () => {
    await open();
    bitbucket.pull().author = "jo";
    lose = (method) => method === "POST";
    await failure(pulls().comment(1, "Hello", "DASH-1 approve 1"));
    await pulls().comment(1, "Hello", "DASH-1 approve 1");
    expect(texts()).toEqual(["Hello"]);
  });

  test("isn't posted while what is there can't be read", async () => {
    await open();
    bitbucket.intercept = (_method, path) =>
      path.includes("/activities") ? new Response("busy", { status: 503 }) : undefined;
    await failure(pulls().review(1, review, "DASH-1 review 1"));
    await failure(pulls().comment(1, "Hello", "DASH-1 approve 1"));
    expect(texts()).toEqual([]);
  });

  test("of a commit that is no longer the head is refused, before anything is posted", async () => {
    await open();
    heads["board/DASH-1"] = NEXT;
    expect((await failure(pulls().review(1, review, "k"))).status).toBe(422);
    expect(texts()).toEqual([]);
    // Without findings to place, it is posted.
    await pulls().review(1, { ...review, comments: undefined } as never, "k");
    expect(texts()).toHaveLength(1);
  });

  test("without findings to place doesn't read the pull request, and keeps its address", async () => {
    await open();
    const plain = { commit: HEAD, body: "Approved", event: "COMMENT" as const };
    const reads = () =>
      bitbucket.requests.filter((r) => r.method === "GET" && /pull-requests\/1$/.test(r.path));
    const it = pulls();
    const before = reads().length;
    const unread = await it.review(1, plain, "DASH-1 approve 1");
    expect(reads().length).toBe(before);
    expect(unread).toEndWith(
      `/pull-requests/1/overview?commentId=${bitbucket.pull().comments.at(-1)?.id}`,
    );
    // Once read, its address is the one Bitbucket gives.
    const { url } = await it.get(1);
    const known = await it.review(1, plain, "DASH-1 review 1");
    expect(reads().length).toBe(before + 1);
    expect(known).toBe(`${url}/overview?commentId=${bitbucket.pull().comments.at(-1)?.id}`);
  });

  test("a place Bitbucket refuses goes in the text; a failure isn't a refusal", async () => {
    await open();
    let status = 400;
    bitbucket.intercept = (method, path) =>
      method === "POST" &&
      path.endsWith("/comments") &&
      (bitbucket.requests.at(-1)?.body as { anchor?: { line: number } } | undefined)?.anchor
        ?.line === 2
        ? refusal(status, "comment.InvalidAnchor", "no")
        : undefined;
    await pulls().review(1, review, "DASH-1 review 1");
    expect(texts()).toEqual(["one", "`src/hello.ts:2`: two", review.body]);
    status = 503;
    await failure(pulls().review(1, review, "DASH-1 review 2"));
    expect(texts()).toHaveLength(4);
  });
});

describe("merging", () => {
  test.each([
    ["squash", "squash"],
    ["merge", "no-ff"],
    ["rebase", "rebase-ff-only"],
  ] as const)("%s is the strategy %s", async (method, strategy) => {
    await open();
    expect(await pulls().enableAutoMerge()).toBe("not_allowed");
    await pulls().merge({ number: 1, head: HEAD }, method);
    expect(bitbucket.pull()).toMatchObject({ state: "MERGED", strategy });
  });

  test("a rebase goes by the strategy's documented flag, whatever its id", async () => {
    await open();
    bitbucket.flags = { "no-ff": "--no-ff", rebased: "rebase + merge --ff-only" };
    bitbucket.strategies = ["no-ff"];
    const error = await failure(pulls().merge({ number: 1, head: HEAD }, "rebase"));
    expect(error.message).toContain("Rebase, fast-forward");
    expect(error.message).toContain("it allows no-ff");
    expect(bitbucket.pull().state).toBe("OPEN");
    bitbucket.strategies = ["no-ff", "rebased"];
    await pulls().merge({ number: 1, head: HEAD }, "rebase");
    expect(bitbucket.pull()).toMatchObject({ state: "MERGED", strategy: "rebased" });
  });

  test("whose answer is lost isn't made again", async () => {
    await open();
    lose = (method) => method === "POST";
    await failure(pulls().merge({ number: 1, head: HEAD }, "squash"));
    const writes = bitbucket.writes().length;
    await pulls().merge({ number: 1, head: HEAD }, "squash");
    expect(bitbucket.writes()).toHaveLength(writes);
  });

  test("is refused for a head that moved on, a veto and a declined one", async () => {
    await open();
    heads["board/DASH-1"] = NEXT;
    expect((await failure(pulls().merge({ number: 1, head: HEAD }, "squash"))).status).toBe(409);
    bitbucket.vetoes = ["Needs 2 approvals"];
    const veto = await failure(pulls().merge({ number: 1, head: NEXT }, "squash"));
    expect(veto.message).toContain("Needs 2 approvals");
    bitbucket.end(1, "DECLINED");
    await failure(pulls().merge({ number: 1, head: NEXT }, "squash"));
    expect(bitbucket.pull().state).toBe("DECLINED");
  });
});

describe("polling", () => {
  const poll = async () => (await pulls().poll(["1"])).pulls[0];

  test("says whether it can merge, and what holds it", async () => {
    await open({ draft: false });
    expect(await poll()).toMatchObject({
      mergeable: "MERGEABLE",
      merge_state: "CLEAN",
      checks: null,
    });
    bitbucket.vetoes = ["Needs 2 approvals"];
    expect(await poll()).toMatchObject({ merge_state: "BLOCKED", holds: ["Needs 2 approvals"] });
    bitbucket.conflicted = true;
    expect(await poll()).toMatchObject({ mergeable: "CONFLICTING", merge_state: "DIRTY" });
    bitbucket.conflicted = false;
    bitbucket.vetoes = [];
    bitbucket.outcome = "UNKNOWN";
    expect(await poll()).toMatchObject({ mergeable: "UNKNOWN", merge_state: "UNKNOWN" });
  });

  test("a draft is never ready to merge", async () => {
    await open();
    expect(await poll()).toMatchObject({ draft: true, merge_state: "DRAFT" });
  });

  test("one request that fails leaves its pull request out, and says so", async () => {
    heads["board/DASH-2"] = NEXT;
    await open();
    await open({ head: "board/DASH-2" });
    for (const part of ["/pull-requests/1", "/pull-requests/1/merge", `/commits/${HEAD}`]) {
      bitbucket.intercept = (_method, path) =>
        path.split("?")[0]?.endsWith(part) ? new Response("busy", { status: 502 }) : undefined;
      const answer = await pulls().poll(["1", "2"]);
      expect(answer.pulls.map((p) => p.number)).toEqual([2]);
      expect(answer.error).toBeInstanceOf(ForgeError);
    }
  });

  test("a node that goes away in the middle ends it, keeping what was read", async () => {
    heads["board/DASH-2"] = NEXT;
    await open();
    await open({ head: "board/DASH-2" });
    lose = (_method, url) => url.endsWith("/pull-requests/2/merge");
    const before = bitbucket.requests.length;
    const answer = await pulls().poll(["1", "2", "1"]);
    expect(answer.pulls.map((p) => p.number)).toEqual([1]);
    expect(answer.error).toBeInstanceOf(ForgeUnreachable);
    expect(bitbucket.requests.length - before).toBe(5);
  });

  test("a deleted pull request is said to be; a repository that isn't found is an error", async () => {
    expect(await pulls().poll(["7"])).toEqual({ pulls: [], deleted: ["7"] });
    bitbucket.intercept = () =>
      refusal(404, "repository.NoSuchRepositoryException", "Repository does not exist.");
    expect((await pulls().poll(["7"])).error).toBeInstanceOf(ForgeError);
  });
});

describe("checks", () => {
  test("are the head's builds, over all pages, with those the repository requires", async () => {
    await open();
    bitbucket.pageSize = 1;
    bitbucket.builds.set(HEAD, [
      { key: "LINT-3", parent: "LINT", name: "Lint", state: "FAILED", description: "2 problems" },
      { key: "TEST-3", parent: "TEST", state: "INPROGRESS", url: "https://ci.example.com/3" },
      { key: "DOCS", state: "SUCCESSFUL" },
    ]);
    const matcher = (id: string, type: string) => ({ id, type: { id: type } });
    bitbucket.conditions = [
      { buildParentKeys: ["LINT"], refMatcher: matcher("refs/heads/main", "BRANCH") },
      { buildParentKeys: ["TEST"], refMatcher: matcher("refs/heads/release", "BRANCH") },
      { buildParentKeys: ["DOCS"], refMatcher: matcher("ANY_REF_MATCHER_ID", "ANY_REF") },
    ];
    const { head, checks } = await pulls().checks("1");
    expect(head).toBe(HEAD);
    expect(checks).toEqual([
      {
        name: "Lint",
        required: true,
        state: "failing",
        conclusion: "failed",
        output: "2 problems",
      },
      {
        name: "TEST-3",
        required: false,
        state: "pending",
        conclusion: "inprogress",
        url: "https://ci.example.com/3",
      },
      { name: "DOCS", required: true, state: "passing", conclusion: "successful" },
    ]);
    expect((await pulls().poll(["1"])).pulls[0]?.checks).toBe("FAILURE");
    bitbucket.conditions = [];
    bitbucket.minimumBuilds = 1;
    expect((await pulls().checks("1")).checks.every((c) => c.required)).toBe(true);
  });

  test.each([
    [{ requiredSuccessfulBuilds: 2 }, true],
    [{ requiredSuccessfulBuilds: { enabled: true, count: "2" } }, true],
    [{ requiredSuccessfulBuilds: { enabled: false, count: "2" } }, false],
    [{ [MERGE_CHECK]: { enabled: true, count: 1 } }, true],
    [{ [MERGE_CHECK]: { enabled: false, count: 1 }, requiredSuccessfulBuilds: 0 }, false],
  ])("a minimum of builds as %j makes them required: %p", async (settings, required) => {
    await open();
    bitbucket.builds.set(HEAD, [{ key: "A", state: "FAILED" }]);
    bitbucket.intercept = (_method, path) =>
      path.endsWith("/settings/pull-requests") ? Response.json(settings) : undefined;
    expect((await pulls().checks("1")).checks.map((c) => c.required)).toEqual([required]);
  });

  test("aren't known when a page or the rules can't be read", async () => {
    await open();
    bitbucket.pageSize = 1;
    bitbucket.builds.set(HEAD, [
      { key: "A", state: "SUCCESSFUL" },
      { key: "B", state: "FAILED" },
    ]);
    for (const part of ["start=1", "/conditions", "/settings/pull-requests"]) {
      bitbucket.intercept = (_method, path) =>
        path.includes(part) ? new Response("busy", { status: 503 }) : undefined;
      await failure(pulls().checks("1"));
    }
  });
});
