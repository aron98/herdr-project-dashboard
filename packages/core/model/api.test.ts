import { describe, expect, test } from "bun:test";
import {
  ApiErrorBodySchema,
  ChangeBatchSchema,
  CLIENT_CONFIG_DEFAULTS,
  CLIENT_CONFIG_KEYS,
  ClientConfigSchema,
  FeedHelloSchema,
  HealthSchema,
  inputChunks,
  WS_MAX_MESSAGE,
} from "./api.ts";
import { CONFIG_DEFAULTS } from "./config.ts";

const change = {
  kind: "ticket" as const,
  project: "dash",
  key: "DASH-7",
  seq: 3,
  at: "2026-12-01T08:00:00.000Z",
};

describe("API wire types", () => {
  test("a change batch (§13.1)", () => {
    const batch = { cursor: "0123456789ab.3", changes: [change], reset: false };
    expect(ChangeBatchSchema.parse(batch)).toEqual(batch);
    expect(ChangeBatchSchema.safeParse({ ...batch, reset: undefined }).success).toBe(false);
    expect(
      ChangeBatchSchema.safeParse({ ...batch, changes: [{ ...change, kind: "project" }] }).success,
    ).toBe(false);
    expect(
      ChangeBatchSchema.safeParse({ ...batch, changes: [{ ...change, key: "dash-7" }] }).success,
    ).toBe(false);
    const inbox = { kind: "inbox" as const, seq: 4, at: change.at };
    expect(ChangeBatchSchema.parse({ ...batch, changes: [inbox] }).changes).toEqual([inbox]);
    expect(
      ChangeBatchSchema.safeParse({ ...batch, changes: [{ ...inbox, project: "dash" }] }).success,
    ).toBe(false);
  });

  test("the WebSocket's first message (§13.2)", () => {
    expect(FeedHelloSchema.parse({ token: "t", since: "c" })).toEqual({ token: "t", since: "c" });
    expect(FeedHelloSchema.parse({ token: "t", since: null })).toEqual({ token: "t", since: null });
    expect(FeedHelloSchema.safeParse({ since: "c" }).success).toBe(false);
    expect(FeedHelloSchema.safeParse({ token: "" }).success).toBe(false);
    expect(FeedHelloSchema.safeParse({ token: "t", since: 1 }).success).toBe(false);
  });

  test("health (§13.3)", () => {
    const health = {
      status: "degraded" as const,
      version: "0.3.0",
      started_at: "2026-12-01T08:00:00.000Z",
      node_reachability: "checked" as const,
      nodes_checked_at: "2026-12-01T08:00:30.000Z",
      problems: {
        invalid_files: [
          { path: "projects/dash/tickets/DASH-7.md", message: "…", field: "status", line: 4 },
        ],
        unreachable_nodes: [{ node: "gpu-box", message: "…" }],
      },
    };
    expect(HealthSchema.parse(health)).toEqual(health);
    expect(HealthSchema.safeParse({ ...health, status: "bad" }).success).toBe(false);
    expect(
      HealthSchema.parse({ ...health, node_reachability: "unknown", nodes_checked_at: null }),
    ).toEqual({
      ...health,
      node_reachability: "unknown",
      nodes_checked_at: null,
    });
  });

  test("an error body (§13.3)", () => {
    const body = { error: { code: "not_found", message: "no", details: { project: "x" } } };
    expect(ApiErrorBodySchema.parse(body)).toEqual(body);
    expect(ApiErrorBodySchema.safeParse({ code: "x" }).success).toBe(false);
  });

  test("client.toml (§12.4)", () => {
    const config = { url: "http://127.0.0.1:7317", token_file: "~/.config/herdr-board/token" };
    expect(ClientConfigSchema.parse(config)).toEqual(config);
    expect(ClientConfigSchema.parse({})).toEqual({});
    expect(ClientConfigSchema.safeParse({ url: "ftp://homelab" }).success).toBe(false);
    expect(ClientConfigSchema.safeParse({ other: "x" }).success).toBe(false);
    expect(ClientConfigSchema.safeParse({ url: "https://homelab:7317/" }).success).toBe(true);
    expect(ClientConfigSchema.safeParse({ url: "http://homelab/v1" }).success).toBe(false);
    expect(CLIENT_CONFIG_KEYS).toEqual(["url", "token_file"]);
  });

  test("the client defaults match the engine's default address", () => {
    expect(CLIENT_CONFIG_DEFAULTS.url).toBe(`http://${CONFIG_DEFAULTS.bind}`);
  });
});

test("inputChunks cuts input into messages of at most WS_MAX_MESSAGE bytes, in order", () => {
  expect(inputChunks(new Uint8Array(0))).toEqual([]);
  const data = Uint8Array.from({ length: 2 * WS_MAX_MESSAGE + 5 }, (_, i) => i % 251);
  const chunks = inputChunks(data);
  expect(chunks.map((c) => c.length)).toEqual([WS_MAX_MESSAGE, WS_MAX_MESSAGE, 5]);
  expect(Uint8Array.from(chunks.flatMap((c) => [...c]))).toEqual(data);
});
