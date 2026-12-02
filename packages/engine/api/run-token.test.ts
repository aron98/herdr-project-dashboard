/** Run tokens (§13.2): which routes they may use, and only for their own ticket and project. */
import { expect, test } from "bun:test";
import type { Run } from "@herdr-board/core";
import { json } from "./errors.ts";
import { Router } from "./router.ts";
import { createHandler } from "./server.ts";

const HUMAN = "human-token-0123456789";
const RUN_TOKEN = "run-token-0123456789";
const RUN = {
  id: "r_1",
  kind: "implement",
  project: "dash",
  ticket: "DASH-1",
} as Run;

const router = new Router()
  .get("/v1/pulse", ({ caller }) => json({ caller: caller?.type }))
  .get("/v1/tickets/:key", ({ caller }) => json({ caller: caller?.type }), { runToken: true })
  .get("/v1/projects/:slug", ({ caller }) => json({ caller: caller?.type }), { runToken: true });
const handle = createHandler(
  router,
  HUMAN,
  () => {},
  (t) => (t === RUN_TOKEN ? RUN : undefined),
);

async function get(path: string, token: string): Promise<[number, unknown]> {
  const response = await handle(
    new Request(`http://127.0.0.1${path}`, { headers: { Authorization: `Bearer ${token}` } }),
  );
  return [response.status, await response.json()];
}

test("a run token reaches its own ticket and project", async () => {
  expect(await get("/v1/tickets/DASH-1", RUN_TOKEN)).toEqual([200, { caller: "run" }]);
  expect(await get("/v1/projects/dash", RUN_TOKEN)).toEqual([200, { caller: "run" }]);
  expect(await get("/v1/tickets/DASH-2", HUMAN)).toEqual([200, { caller: "human" }]);
});

test("a run token is refused other tickets, other projects and routes not marked for it", async () => {
  for (const path of ["/v1/tickets/DASH-2", "/v1/projects/other", "/v1/pulse"]) {
    const [status, body] = await get(path, RUN_TOKEN);
    expect(status).toBe(403);
    expect(body).toMatchObject({ error: { code: "run_token_refused" } });
  }
});

test("an unknown token is a 401, as without run tokens", async () => {
  expect((await get("/v1/tickets/DASH-1", "nope"))[0]).toBe(401);
  const humanOnly = createHandler(router, HUMAN, () => {});
  const response = await humanOnly(
    new Request("http://127.0.0.1/v1/tickets/DASH-1", {
      headers: { Authorization: `Bearer ${RUN_TOKEN}` },
    }),
  );
  expect(response.status).toBe(401);
});
