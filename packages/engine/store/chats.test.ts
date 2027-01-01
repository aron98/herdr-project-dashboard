import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChatRecord } from "@herdr-board/core";
import { Chats } from "./chats.ts";
import { removeDir, tempDir } from "./test-support.test-helpers.ts";

const AT = "2026-12-01T12:00:00Z";
const ID = "c_0123456789ab";
const record = (more: Partial<ChatRecord> = {}): ChatRecord => ({
  id: ID,
  project: "dash",
  title: "T",
  created: AT,
  updated: AT,
  ...more,
});
const message = (seq: number) =>
  ({ seq, at: AT, from: "person", text: `m${seq}`, run: null }) as const;

let dir = "";
let root = "";
let changes: string[] = [];
beforeEach(async () => {
  dir = await tempDir();
  root = join(dir, "chats");
  changes = [];
});
afterEach(() => removeDir(dir));
const load = () => Chats.load(root, (project, id) => changes.push(`${project}/${id}`));
const file = (name: string) => join(root, "dash", name);

test("keeps a chat and its messages, readable by its user only, over a restart", async () => {
  const chats = await load();
  await chats.create(record(), [message(1)]);
  await chats.update(ID, (c) => ({ messages: [...c.messages, message(2)] }));
  expect(changes).toEqual([`dash/${ID}`, `dash/${ID}`]);
  expect((await stat(root)).mode & 0o777).toBe(0o700);
  for (const name of await readdir(join(root, "dash"))) {
    expect((await stat(file(name))).mode & 0o777).toBe(0o600);
  }
  expect((await readFile(file(`${ID}.jsonl`), "utf8")).trim().split("\n")).toHaveLength(2);
  await chmod(file(`${ID}.jsonl`), 0o644);
  const again = await load();
  expect(again.get(ID)).toEqual({ record: record(), messages: [message(1), message(2)] });
  expect((await stat(file(`${ID}.jsonl`))).mode & 0o777).toBe(0o600);
});

test("changes at once follow each other; a change that says nothing writes nothing", async () => {
  const chats = await load();
  await chats.create(record());
  await Promise.all(
    Array.from({ length: 20 }, () =>
      chats.update(ID, (c) => ({ messages: [...c.messages, message(c.messages.length + 1)] })),
    ),
  );
  expect(chats.get(ID)?.messages.map((m) => m.seq)).toEqual(
    Array.from({ length: 20 }, (_, i) => i + 1),
  );
  const before = changes.length;
  await chats.update(ID, () => undefined);
  expect(changes).toHaveLength(before);
  expect(await chats.update("c_ffffffffffff", () => ({}))).toBeUndefined();
  expect(chats.create(record())).rejects.toThrow("exists");
});

test("lists a project's chats, newest first", async () => {
  const chats = await load();
  await chats.create(record());
  await chats.create(record({ id: "c_111111111111", created: "2026-12-02T12:00:00Z" }));
  await chats.create(record({ id: "c_222222222222", project: "other" }));
  expect(chats.list("dash").map((c) => c.record.id)).toEqual(["c_111111111111", ID]);
});

test("removes both files", async () => {
  const chats = await load();
  await chats.create(record(), [message(1)]);
  await chats.remove(ID);
  expect(chats.has(ID)).toBe(false);
  expect(await readdir(join(root, "dash"))).toEqual([]);
});

test.each([
  ["a record that isn't JSON", { [`${ID}.json`]: "{" }, `dash/${ID}.json`],
  [
    "another chat's record",
    { [`${ID}.json`]: JSON.stringify(record({ project: "other" })) },
    `dash/${ID}.json`,
  ],
  ["messages without their chat", { [`${ID}.jsonl`]: "" }, `dash/${ID}.jsonl`],
  [
    "messages out of order",
    {
      [`${ID}.json`]: JSON.stringify(record()),
      [`${ID}.jsonl`]: `${JSON.stringify(message(2))}\n${JSON.stringify(message(2))}\n`,
    },
    `dash/${ID}.jsonl`,
  ],
])("reports %s and leaves it as it is", async (_, files, path) => {
  await mkdir(join(root, "dash"), { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(file(name), text as string);
  const chats = await load();
  expect(chats.get(ID)).toBeUndefined();
  expect(chats.has(ID)).toBe(true);
  expect(chats.problems().map((p) => p.path)).toEqual([path]);
  expect((await chats.look(ID)).problem?.path).toBe(path);
  expect((await chats.remove(ID))?.path).toBe(path);
  expect(await chats.update(ID, () => ({}))).toBeUndefined();
  for (const [name, text] of Object.entries(files)) {
    expect(await readFile(file(name), "utf8")).toBe(text as string);
  }
  // Fixed by hand, it is there without a restart.
  await writeFile(file(`${ID}.json`), JSON.stringify(record()));
  await writeFile(file(`${ID}.jsonl`), `${JSON.stringify(message(1))}\n`);
  expect((await chats.look(ID)).problem).toBeUndefined();
  expect(chats.get(ID)?.messages).toHaveLength(1);
});

test("what the person does to the files while it runs is read before a write or a delete", async () => {
  const chats = await load();
  await chats.create(record(), [message(1)]);
  // Edited: the edit stays.
  await writeFile(file(`${ID}.json`), JSON.stringify(record({ title: "Mine" })));
  await chats.update(ID, (c) => ({ messages: [...c.messages, message(2)] }));
  expect(chats.get(ID)).toEqual({
    record: record({ title: "Mine" }),
    messages: [message(1), message(2)],
  });
  // Broken: neither file is written or deleted.
  await writeFile(file(`${ID}.jsonl`), "not json\n");
  changes = [];
  expect(await chats.update(ID, () => ({ messages: [] }))).toBeUndefined();
  expect(changes).toEqual([`dash/${ID}`]);
  expect((await chats.remove(ID))?.path).toBe(`dash/${ID}.jsonl`);
  expect(await readFile(file(`${ID}.jsonl`), "utf8")).toBe("not json\n");
  expect((await readdir(join(root, "dash"))).sort()).toEqual([`${ID}.json`, `${ID}.jsonl`]);
  // Its messages removed: a chat without any.
  await rm(file(`${ID}.jsonl`));
  expect((await chats.look(ID)).chat?.messages).toEqual([]);
  // Both removed: gone, and not made again.
  await rm(file(`${ID}.json`));
  expect(await chats.update(ID, () => ({ messages: [message(1)] }))).toBeUndefined();
  expect(await chats.look(ID)).toEqual({});
  expect(chats.has(ID)).toBe(false);
  expect(await readdir(join(root, "dash"))).toEqual([]);
  // Put back.
  await writeFile(file(`${ID}.json`), JSON.stringify(record()));
  expect((await chats.look(ID)).chat?.record.title).toBe("T");
  expect(await chats.look("../dash")).toEqual({});
});

test("a copy in another project's folder doesn't hide the chat", async () => {
  await (await load()).create(record());
  for (const other of ["aaa", "zzz"]) {
    await mkdir(join(root, other));
    await writeFile(join(root, other, `${ID}.json`), JSON.stringify(record()));
  }
  expect((await load()).get(ID)?.record.project).toBe("dash");
});
