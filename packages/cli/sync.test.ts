/** `board sync status | link | unlink | now | resolve` (§13.4, §14) against the engine and a fake GitHub. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type EngineServer,
  GitHubAppService,
  Store,
  SyncService,
  startServer,
} from "@herdr-board/engine";
import { appKeyPair, FakeGitHub } from "../../test/fake-github/github.ts";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { main } from "./main.ts";

const TOKEN = "test-token-0123456789";
const keys = appKeyPair();

let dir: string;
let store: Store;
let server: EngineServer;
let sync: SyncService;
let github: FakeGitHub;

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "data/projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "data/projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@github.com:octo/dash.git"\n',
  );
  await writeFile(
    join(dir, "data/projects/dash/tickets/DASH-1.md"),
    "---\nkey: DASH-1\ntype: task\ntitle: One\nstatus: todo\ncreated: 2026-12-16T09:00:00Z\nupdated: 2026-12-16T09:00:00Z\n---\n",
  );
  const keyFile = join(dir, "app.pem");
  await writeFile(keyFile, keys.privateKey, { mode: 0o600 });
  github = new FakeGitHub({ appId: 42, publicKey: keys.publicKey });
  github.repo("octo/dash");
  github.install({ id: 7, account: "octo", permissions: { issues: "write", metadata: "read" } });
  github.issue("octo/dash", { title: "From GitHub", author: "octo" });
  store = await Store.open({ dataDir: join(dir, "data"), watch: false });
  const app = new GitHubAppService({
    config: () => ({ app_id: 42, private_key_file: keyFile }),
    home: dir,
    apiUrl: github.url,
    fetch: github.fetch,
  });
  sync = new SyncService({ store, github: app, createIntervalMs: 0 });
  server = startServer({
    store,
    humanToken: TOKEN,
    bind: "127.0.0.1:0",
    github: app,
    sync,
  });
});

afterEach(async () => {
  await sync.stop();
  await server.stop();
  await store.close();
  await removeDir(dir);
});

async function board(
  argv: string[],
  ask: (q: string) => Promise<boolean | undefined> = async () => undefined,
  url = server.url.origin,
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    env: { BOARD_URL: url, BOARD_TOKEN: TOKEN },
    home: dir,
    configDir: join(dir, "config"),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    ask,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function idle(): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (sync.status("dash").state !== "linking") return;
    await Bun.sleep(5);
  }
}

test("sync link --dry-run says what it would do; link asks for the logins in people", async () => {
  const dry = await board(["sync", "link", "dash", "--dry-run"]);
  expect(dry.code).toBe(0);
  expect(dry.out).toContain("Would import 1 issue(s), export 1 ticket(s) and match 0.");
  expect(store.project("dash")?.sync).toBeUndefined();

  // Without a terminal the question isn't asked, and nothing is linked.
  const refused = await board(["sync", "link", "dash"]);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("octo may change tickets from GitHub");
  expect(store.project("dash")?.sync).toBeUndefined();

  const asked: string[] = [];
  const linked = await board(["sync", "link", "dash", "--into", "todo"], async (q) => {
    asked.push(q);
    return true;
  });
  expect(linked.code).toBe(0);
  expect(asked).toHaveLength(1);
  expect(linked.out).toContain("Linking dash to octo/dash");
  await idle();

  const status = await board(["sync", "status"]);
  expect(status.code).toBe(0);
  expect(status.out.split("\n")[0]).toMatch(/^PROJECT +REPOSITORY +STATE +TICKETS/);
  expect(status.out).toMatch(/dash +octo\/dash +idle +2 +0 +2\/2/);
  expect(store.tickets("dash").map((t) => [t.title, t.status])).toEqual([
    ["One", "todo"],
    ["From GitHub", "todo"],
  ]);

  const json = await board(["--json", "sync", "status", "dash"]);
  expect(JSON.parse(json.out)).toMatchObject({ project: "dash", sync: { linked: true } });

  const unlinked = await board(["sync", "unlink", "dash"]);
  expect(unlinked.code).toBe(0);
  expect(store.project("dash")?.sync).toBeUndefined();
  expect((await board(["sync", "status"])).out).toBe("No project is linked to GitHub's issues.");
});

test("sync link sends back the repository and people the question named", async () => {
  const bodies: Record<string, unknown>[] = [];
  // An engine that asks twice, as when the repository becomes public meanwhile.
  const asks = [
    { settings: ["sync.people"], repo: "octo/dash", people: ["octo"] },
    { settings: ["sync.repo"], repo: "octo/dash", people: ["octo"] },
  ];
  const engine = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new globalThis.URL(request.url);
      if (!pathname.endsWith("/sync/link")) {
        return fetch(new globalThis.URL(pathname, server.url), { headers: request.headers });
      }
      bodies.push((await request.json()) as Record<string, unknown>);
      const details = asks[bodies.length - 1];
      if (details === undefined)
        return Response.json({ sync: { settings: { repo: "octo/dash" } } });
      const error = { code: "confirmation_required", message: "Confirm it. Send it.", details };
      return Response.json({ error }, { status: 409 });
    },
  });
  try {
    const linked = await board(
      ["sync", "link", "dash", "--into", "todo"],
      async () => true,
      engine.url.origin,
    );
    expect(linked.err).toBe("");
    expect(linked.code).toBe(0);
  } finally {
    await engine.stop(true);
  }
  const named = { into: "todo", repo: "octo/dash", people: ["octo"] };
  expect(bodies).toEqual([
    { into: "todo", confirm: [] },
    { ...named, confirm: ["sync.people"] },
    { ...named, confirm: ["sync.people", "sync.repo"] },
  ]);
});

test("sync link --yes confirms without asking", async () => {
  const linked = await board(["sync", "link", "dash", "--yes", "--import", "none"], async () => {
    throw new Error("not asked");
  });
  expect(linked.code).toBe(0);
  await idle();
  expect(store.tickets("dash")).toHaveLength(1);
  expect(github.knownRepo("octo/dash").issues).toHaveLength(2);
});

test("a ticket linked to an issue the repository doesn't list is said in the dry run and the status", async () => {
  const ticket = store.ticket("dash", "DASH-1");
  if (!ticket) throw new Error("no DASH-1");
  await store.writeTicket(
    "dash",
    { ...ticket, external: { adapter: "github", repo: "octo/dash", number: 9 } },
    "human",
  );
  const said = "DASH-1 is linked to #9, which the repository doesn't list";
  const dry = await board(["sync", "link", "dash", "--dry-run"]);
  expect(dry.out).toContain(said);
  expect((await board(["sync", "link", "dash", "--yes"])).code).toBe(0);
  await idle();
  expect((await board(["sync", "status", "dash"])).out).toContain(`dash: ${said}`);
});

test("sync now reads GitHub's changes at once, and resolve settles a conflict", async () => {
  expect((await board(["sync", "now", "dash"])).err).toContain("isn't linked");
  await board(["sync", "link", "dash", "--yes"]);
  await idle();
  const issue = github.knownRepo("octo/dash").issues.find((i) => i.title === "One");
  if (!issue) throw new Error("not exported");
  await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, title: "Board's" }), "human");
  // GitHub's stamps are whole seconds: a later one, so the change shows.
  const later = new Date(Date.now() + 5000).toISOString();
  github.issues.edit(github.knownRepo("octo/dash"), issue.number, "octo", { title: "GitHub's" });
  issue.updated_at = later;
  const now = await board(["sync", "now", "dash"]);
  expect(now.code).toBe(0);
  expect(now.out).toContain("Syncing dash now");
  for (let i = 0; i < 400 && sync.status("dash").conflicts === 0; i++) await Bun.sleep(5);
  expect(sync.status("dash").conflicts).toBe(1);

  const wrong = await board(["sync", "resolve", "DASH-1", "title"]);
  expect(wrong.err).toContain("--take must be board or github");
  const resolved = await board(["sync", "resolve", "DASH-1", "title", "--take", "github"]);
  expect(resolved.out).toBe("DASH-1: its title is now GitHub's.");
  expect(store.ticket("dash", "DASH-1")?.title).toBe("GitHub's");
  const again = await board(["sync", "resolve", "DASH-1", "title", "--take", "board"]);
  expect(again.code).toBe(1);
  expect(again.err).toContain("doesn't wait");
});
