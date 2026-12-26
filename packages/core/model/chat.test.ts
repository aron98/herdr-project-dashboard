import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { ChatMessageSchema, ChatRecordSchema, ChatTitleSchema } from "./chat.ts";
import { ChatDraftSubmissionSchema } from "./draft.ts";
import { RunSchema } from "./run.ts";

const AT = "2026-12-01T12:00:00Z";
const CHAT = "c_0123456789ab";

describe("a chat's messages", () => {
  const base = { seq: 1, at: AT, text: "Hi", run: null };
  test.each([
    [true, { ...base, from: "person", queued: true }],
    [true, { ...base, from: "agent", run: "r_1" }],
    [true, { ...base, from: "engine", about: { kind: "ended", ended: "idle" } }],
    [false, { ...base, from: "agent", queued: true }],
    [false, { ...base, from: "engine" }],
    [false, { ...base, from: "person", about: { kind: "blocked" } }],
    [false, { ...base, from: "person", seq: 0 }],
    [false, { ...base, from: "engine", about: { kind: "ended", ended: "bored" } }],
  ])("%p: %j", (valid, message) => {
    expect(ChatMessageSchema.safeParse(message).success).toBe(valid);
  });
});

test("a chat's title is one line of at most 60 characters", () => {
  for (const title of ["", "  ", "a\nb", "x".repeat(61)]) {
    expect(ChatTitleSchema.safeParse(title).success).toBe(false);
  }
  expect(ChatTitleSchema.safeParse("😀".repeat(60)).success).toBe(true);
});

test("a chat's id can't be a path", () => {
  const record = { id: CHAT, project: "dash", title: "T", created: AT, updated: AT };
  expect(ChatRecordSchema.safeParse(record).success).toBe(true);
  expect(ChatRecordSchema.safeParse({ ...record, id: "../c_0123456789ab" }).success).toBe(false);
});

test("a chat run names its chat and no ticket; no other run has a chat", () => {
  const run = {
    id: "r_1",
    kind: "chat",
    project: "dash",
    ticket: null,
    chat: CHAT,
    profile: "chat",
    node: "self",
    terminal: null,
    worktree: null,
    branch: null,
    state: "starting",
    started_at: AT,
    ended_at: null,
  };
  const valid = (more: object) => RunSchema.safeParse({ ...run, ...more }).success;
  expect(valid({})).toBe(true);
  expect(valid({ chat: undefined })).toBe(false);
  expect(valid({ ticket: "DASH-1" })).toBe(false);
  expect(valid({ kind: "plan" })).toBe(false);
  expect(valid({ kind: "plan", chat: undefined })).toBe(true);
});

test("the chat template's example is a draft the engine takes", async () => {
  const text = await readFile(new URL("../../../prompts/chat.md", import.meta.url), "utf8");
  const example = /```json\n([\s\S]*?)```/.exec(text)?.[1] as string;
  expect(ChatDraftSubmissionSchema.parse(JSON.parse(example)).tickets).toHaveLength(2);
});
