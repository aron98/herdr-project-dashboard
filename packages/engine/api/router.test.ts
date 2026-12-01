import { expect, test } from "bun:test";
import { ApiError } from "./errors.ts";
import { Router } from "./router.ts";

const ok = () => new Response("ok");

function status(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof ApiError ? error.status : -1;
  }
  return undefined;
}

test("matches literal and parameter segments, ignoring trailing slashes", () => {
  const router = new Router().get("/v1/projects/:slug/tickets", ok);
  expect(router.match("GET", "/v1/projects/dash/tickets").params).toEqual({ slug: "dash" });
  expect(router.match("GET", "/v1/projects/dash/tickets/").params).toEqual({ slug: "dash" });
  expect(status(() => router.match("GET", "/v1/projects/dash"))).toBe(404);
  expect(status(() => router.match("GET", "/v1/projects//tickets"))).toBe(404);
});

test("a literal route and a parameter route can share a prefix", () => {
  const a = () => new Response("a");
  const b = () => new Response("b");
  const router = new Router().get("/v1/runs/:id", a).post("/v1/runs/:id/restart", b);
  expect(router.match("GET", "/v1/runs/7").handler).toBe(a);
  expect(router.match("POST", "/v1/runs/7/restart").handler).toBe(b);
  expect(status(() => router.match("DELETE", "/v1/runs/7"))).toBe(405);
});

test("a malformed escape doesn't match", () => {
  const router = new Router().get("/v1/tickets/:key", ok);
  expect(status(() => router.match("GET", "/v1/tickets/%E0%A4%A"))).toBe(404);
});
